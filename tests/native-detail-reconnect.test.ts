import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { CloseAllUnavailable, delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { defaultProfile, mockProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import {
  ConnectionEventsSchema,
  ConnectionSchema,
  DownloadTaildropFileChunkSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StatusSchema,
  TaildropInboxSchema,
  USBIPServerStatusUpdateSchema,
  VersionSchema,
} from "@/proto/daemon/started_service_pb";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function statusFixture() {
  const client = createMockClient();
  const initial = deferred();
  const lost = deferred();
  const resumed = deferred();
  const followup = deferred();
  let watches = 0;
  const subscribeStatus = vi.fn<typeof client.subscribeStatus>(async function* (_, options) {
    if (++watches === 1) {
      await initial.promise;
      yield create(StatusSchema, { memory: 1n });
      await lost.promise;
      throw new ConnectError("Fixture status stream interrupted", Code.Unavailable);
    }
    await resumed.promise;
    yield create(StatusSchema, { memory: 2n });
    await followup.promise;
    yield create(StatusSchema, { memory: 3n });
    await delay(60_000, options!.signal!);
  });
  const release = () => {
    initial.release();
    lost.release();
    resumed.release();
    followup.release();
  };
  return { client, subscribeStatus, initial, lost, resumed, followup, release };
}

function idleRecoveryFixture() {
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const idle = deferred();
  const started = deferred();
  const getVersion = vi.fn(client.getVersion);
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const session = new InstanceSession({
    ...client, getVersion, subscribeStatus, subscribeNotifications,
    async *subscribeServiceStatus(_, options) {
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await idle.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.IDLE });
      await started.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(60_000, options!.signal!);
    },
  }, defaultProfile);
  async function connect() {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().phase).toBe("connected");
    getVersion.mockClear();
  }
  async function beginFallback() {
    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(0);
    session.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(getVersion).toHaveBeenCalledTimes(1);
    idle.release();
    await vi.advanceTimersByTimeAsync(150);
    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", status: { memory: 2n } });
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();
  }
  function disconnect() {
    session.disconnect();
    idle.release();
    started.release();
    fixture.release();
  }
  return { ...fixture, session, getVersion, subscribeNotifications, started, connect, beginFallback, disconnect };
}

it.each([4, 5, null])("opens detail only after accepted revalidation and a resumed status frame (%s)", async (apiVersion) => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const getVersion = vi.fn(client.getVersion);
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const subscribeUSBIPServerStatus = vi.fn(client.subscribeUSBIPServerStatus);
  const subscribeOutbounds = vi.fn(client.subscribeOutbounds);
  const metadata = deferred();
  const session = new InstanceSession({
    ...client, getVersion, subscribeStatus, subscribeNotifications, subscribeUSBIPServerStatus, subscribeOutbounds,
  }, defaultProfile);
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().phase).toBe("connected");
    getVersion.mockClear().mockImplementationOnce(async () => {
      await metadata.promise;
      if (apiVersion === null) throw new ConnectError("Fixture version denied", Code.PermissionDenied);
      return create(VersionSchema, { version: "1.14.0", apiVersion });
    });

    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "reconnecting", streamErrors: { status: expect.any(String) } });
    session.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(subscribeStatus).toHaveBeenCalledTimes(1);
    expect(subscribeNotifications).not.toHaveBeenCalled();

    session.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(subscribeUSBIPServerStatus).not.toHaveBeenCalled();
    metadata.release();
    await vi.advanceTimersByTimeAsync(200);

    if (apiVersion === 4) {
      expect(subscribeStatus).toHaveBeenCalledTimes(2);
      expect(session.getSnapshot()).toMatchObject({ phase: "reconnecting", streamErrors: { status: expect.any(String) } });
      expect(subscribeUSBIPServerStatus).not.toHaveBeenCalled();
      session.setDetailChannel("outbounds");
      await vi.advanceTimersByTimeAsync(200);
      expect(subscribeOutbounds).not.toHaveBeenCalled();

      fixture.resumed.release();
      await vi.advanceTimersByTimeAsync(200);
      expect(session.getSnapshot()).toMatchObject({ phase: "connected", loaded: { outbounds: true } });
      expect(subscribeOutbounds).toHaveBeenCalledTimes(1);
    } else {
      expect(session.getSnapshot().phase).toBe("error");
      expect(session.getSnapshot().error).toContain(apiVersion === 5 ? "Unsupported API" : "denied access");
      expect(session.signal?.aborted).toBe(apiVersion === 5);
      expect(subscribeStatus).toHaveBeenCalledTimes(1);
      session.setDetailChannel("outbounds");
      session.setDetailChannel("notifications");
      fixture.resumed.release();
      await vi.advanceTimersByTimeAsync(200);
      expect(subscribeOutbounds).not.toHaveBeenCalled();
    }
    expect(subscribeNotifications).not.toHaveBeenCalled();
    expect(subscribeUSBIPServerStatus).not.toHaveBeenCalled();
  } finally {
    session.disconnect();
    metadata.release();
    fixture.release();
    vi.useRealTimers();
  }
});

it.each([
  { apiVersion: 4, serviceRestarts: true },
  { apiVersion: 5, serviceRestarts: true },
  { apiVersion: 4, serviceRestarts: false },
])("holds parked and new details for current validation (API $apiVersion, service restarts: $serviceRestarts)", async ({ apiVersion, serviceRestarts }) => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const idle = deferred();
  const started = deferred();
  const latestMetadata = deferred();
  const getVersion = vi.fn(client.getVersion);
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const subscribeConnections = vi.fn(client.subscribeConnections);
  const session = new InstanceSession({
    ...client, getVersion, subscribeStatus, subscribeNotifications, subscribeConnections,
    async *subscribeServiceStatus(_, options) {
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await idle.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.IDLE });
      await started.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(60_000, options!.signal!);
    },
  }, defaultProfile);
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().phase).toBe("connected");
    subscribeConnections.mockClear();
    getVersion.mockClear()
      .mockImplementationOnce(client.getVersion)
      .mockImplementationOnce(async () => {
        await latestMetadata.promise;
        return create(VersionSchema, { version: "1.14.1", apiVersion });
      });

    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(0);
    session.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();

    idle.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().service?.status).toBe(ServiceStatus_Type.IDLE);
    if (serviceRestarts) {
      started.release();
      await vi.advanceTimersByTimeAsync(150);
      expect(session.getSnapshot().service?.status).toBe(ServiceStatus_Type.STARTED);
    }
    expect(getVersion).toHaveBeenCalledTimes(serviceRestarts ? 2 : 1);

    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().phase).toBe("connected");
    expect(session.getSnapshot().streamErrors.status).toBeUndefined();
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();

    session.setDetailChannel("connections");
    await vi.advanceTimersByTimeAsync(150);
    expect(subscribeConnections).not.toHaveBeenCalled();
    latestMetadata.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(subscribeConnections).not.toHaveBeenCalled();
    expect(subscribeNotifications).not.toHaveBeenCalled();

    fixture.followup.release();
    await vi.advanceTimersByTimeAsync(200);
    if (apiVersion === 4) {
      expect(subscribeConnections).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot()).toMatchObject({ phase: "connected", loaded: { connections: serviceRestarts } });
    } else {
      expect(session.getSnapshot().phase).toBe("error");
      expect(session.getSnapshot().error).toContain("Unsupported API");
      expect(session.signal?.aborted).toBe(true);
      expect(subscribeConnections).not.toHaveBeenCalled();
    }
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();
  } finally {
    session.disconnect();
    idle.release();
    started.release();
    latestMetadata.release();
    fixture.release();
    vi.useRealTimers();
  }
});

it.each([4, 5])("keeps reading and watching status during IDLE revalidation (API %s)", async (apiVersion) => {
  vi.useFakeTimers();
  const fixture = idleRecoveryFixture();
  const { client, session, getVersion, subscribeStatus, subscribeNotifications } = fixture;
  const fallback = deferred();
  try {
    await fixture.connect();
    getVersion.mockImplementationOnce(client.getVersion).mockImplementationOnce(async () => {
      await fallback.promise;
      return create(VersionSchema, { version: "1.14.0", apiVersion });
    });
    await fixture.beginFallback();
    const watch = subscribeStatus.mock.calls[1][1]?.signal;
    const confirmation = getVersion.mock.calls[1][1]?.signal;
    fixture.followup.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().status?.memory).toBe(3n);
    expect(subscribeNotifications).not.toHaveBeenCalled();

    if (apiVersion === 4) {
      await vi.advanceTimersByTimeAsync(9_000);
      expect(watch?.aborted).toBe(true);
      expect(confirmation?.aborted).toBe(true);
      expect(session.getSnapshot()).toMatchObject({ phase: "reconnecting", streamErrors: { status: expect.any(String) } });
      fallback.release();
      await vi.advanceTimersByTimeAsync(150);
    } else {
      fallback.release();
      await vi.advanceTimersByTimeAsync(150);
      expect(watch?.aborted).toBe(true);
      expect(session.getSnapshot().phase).toBe("error");
      expect(session.getSnapshot().streamErrors.status).toContain("Unsupported API");
    }
    expect(subscribeNotifications).not.toHaveBeenCalled();
  } finally {
    fixture.disconnect();
    fallback.release();
    vi.useRealTimers();
  }
});

it("discards a buffered status frame after the watchdog aborts its attempt", async () => {
  vi.useFakeTimers();
  const fixture = idleRecoveryFixture();
  const { client, session, getVersion, subscribeStatus, subscribeNotifications } = fixture;
  try {
    await fixture.connect();
    getVersion.mockImplementationOnce(client.getVersion).mockImplementationOnce(async () =>
      create(VersionSchema, { version: "1.14.1", apiVersion: 4 }));
    await fixture.beginFallback();
    expect(session.getSnapshot().version?.version).toBe("1.14.1");

    await vi.advanceTimersByTimeAsync(9_000);
    expect(subscribeStatus.mock.calls[1][1]?.signal?.aborted).toBe(true);
    fixture.followup.release();
    await vi.advanceTimersByTimeAsync(150);

    expect(session.getSnapshot()).toMatchObject({
      phase: "reconnecting",
      status: { memory: 2n },
      streamErrors: { status: expect.any(String) },
    });
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();
  } finally {
    fixture.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  { alreadyRecovered: false, autoReconnect: true },
  { alreadyRecovered: true, autoReconnect: true },
  { alreadyRecovered: false, autoReconnect: false },
])("holds a new detail while an aborted Status iterator unwinds (recovered: $alreadyRecovered, retry: $autoReconnect)", async ({ alreadyRecovered, autoReconnect }) => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const subscribeOutbounds = vi.fn(client.subscribeOutbounds);
  const session = new InstanceSession({
    ...client, subscribeStatus, subscribeNotifications, subscribeOutbounds,
  }, { ...defaultProfile, preferences: { ...defaultProfile.preferences, autoReconnect } });
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", status: { memory: 1n } });

    if (alreadyRecovered) {
      fixture.lost.release();
      await vi.advanceTimersByTimeAsync(0);
      session.setDetailChannel("notifications");
      await vi.advanceTimersByTimeAsync(1_100);
      expect(subscribeNotifications).not.toHaveBeenCalled();
      fixture.resumed.release();
      await vi.advanceTimersByTimeAsync(200);
      expect(session.getSnapshot()).toMatchObject({ phase: "connected", status: { memory: 2n } });
      expect(subscribeNotifications).toHaveBeenCalledTimes(1);
    }

    const watch = subscribeStatus.mock.calls.at(-1)?.[1]?.signal;
    await vi.advanceTimersByTimeAsync(defaultProfile.preferences.intervalMs * 4 + 5_000);
    expect(watch?.aborted).toBe(true);
    expect(session.getSnapshot().phase).toBe("connected");
    session.setDetailChannel("outbounds");
    await vi.advanceTimersByTimeAsync(200);
    expect(subscribeOutbounds).not.toHaveBeenCalled();

    const heldIterator = alreadyRecovered ? fixture.followup : fixture.lost;
    heldIterator.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot().phase).toBe(autoReconnect ? "reconnecting" : "error");
    expect(subscribeOutbounds).not.toHaveBeenCalled();

    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(subscribeOutbounds).toHaveBeenCalledTimes(autoReconnect ? 1 : 0);
  } finally {
    session.disconnect();
    fixture.release();
    vi.useRealTimers();
  }
});

it.each(["delete", "download", "ready", "downloading"])("revokes the open Taildrop inbox at watchdog abort (%s)", async (action) => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const finishDownload = deferred();
  const remove = vi.fn(client.deleteTaildropFile);
  const subscribeTaildropInbox = vi.fn<typeof client.subscribeTaildropInbox>(async function* (_, options) {
    yield create(TaildropInboxSchema, {
      endpointTag: "fixture", files: [{ name: "sample.txt", size: 1n, modifiedAt: 1n }],
    });
    await delay(60_000, options!.signal!);
  });
  const download = vi.fn<typeof client.downloadTaildropFile>(async function* () {
    yield create(DownloadTaildropFileChunkSchema, { size: 1n });
    if (action === "downloading") await finishDownload.promise;
    yield create(DownloadTaildropFileChunkSchema, { data: Uint8Array.of(1) });
  });
  const session = new InstanceSession({
    ...client, subscribeStatus, subscribeTaildropInbox, deleteTaildropFile: remove, downloadTaildropFile: download,
  }, defaultProfile);
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    const oldId = session.getSnapshot().taildropInbox!.files[0].id;
    let pendingDownload: Promise<void> | undefined;
    if (action === "ready" || action === "downloading") {
      pendingDownload = session.downloadTaildrop(oldId);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getSnapshot().taildropAction).toBe(action);
    }

    await vi.advanceTimersByTimeAsync(defaultProfile.preferences.intervalMs * 4 + 5_000);
    expect(subscribeStatus.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().phase).toBe("connected");
    if (action === "delete") {
      void session.deleteTaildrop(oldId);
      expect(remove).not.toHaveBeenCalled();
    } else if (action === "download") {
      await session.downloadTaildrop(oldId);
      expect(download).not.toHaveBeenCalled();
    } else if (action === "downloading") {
      expect(download.mock.calls[0][1]?.signal?.aborted).toBe(true);
    }
    expect(session.takeTaildropDownload()).toBeUndefined();
    expect(subscribeTaildropInbox.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().taildropInbox).toBeUndefined();
    expect(session.getSnapshot().taildropAction).toBeUndefined();

    finishDownload.release();
    await pendingDownload;
    expect(session.takeTaildropDownload()).toBeUndefined();
    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(subscribeTaildropInbox).toHaveBeenCalledTimes(1);
    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(subscribeTaildropInbox).toHaveBeenCalledTimes(2);
    const freshId = session.getSnapshot().taildropInbox!.files[0].id;
    expect(freshId).not.toBe(oldId);
    await session.downloadTaildrop(freshId);
    expect(session.takeTaildropDownload()).toMatchObject({ filename: "sample.txt.download", blob: { size: 1 } });
  } finally {
    session.disconnect();
    finishDownload.release();
    fixture.release();
    vi.useRealTimers();
  }
});

it("disables current connection export and close at watchdog abort until a fresh reset", async () => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const nextReset = deferred();
  const closeConnection = vi.fn(client.closeConnection);
  const closeAllConnections = vi.fn(client.closeAllConnections);
  let connectionAttempts = 0;
  const id = "fixture-connection";
  const session = new InstanceSession({
    ...client, subscribeStatus, closeConnection, closeAllConnections,
    async *subscribeConnections(_, options) {
      if (++connectionAttempts > 1) await nextReset.promise;
      yield create(ConnectionEventsSchema, {
        reset: true, events: [{ id, connection: create(ConnectionSchema, { id }) }],
      });
      await delay(60_000, options!.signal!);
    },
  }, defaultProfile);
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    const old = session.getSnapshot();
    expect(session.isCurrentConnectionList(old)).toBe(true);
    expect(old.serviceActionsReady).toBe(true);

    await vi.advanceTimersByTimeAsync(defaultProfile.preferences.intervalMs * 4 + 5_000);
    expect(subscribeStatus.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", serviceActionsReady: false });
    expect(session.isCurrentConnectionList(old)).toBe(false);
    await expect(session.closeConnection(id)).rejects.toMatchObject({ code: Code.Unavailable });
    await expect(session.closeAllConnections()).rejects.toBeInstanceOf(CloseAllUnavailable);
    await expect(session.closeConnectionBatch({ ...old, ids: [id] })).resolves.toMatchObject({ unsent: 1 });
    expect(closeConnection).not.toHaveBeenCalled();
    expect(closeAllConnections).not.toHaveBeenCalled();

    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(1_100);
    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.isCurrentConnectionList(session.getSnapshot())).toBe(false);
    nextReset.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.isCurrentConnectionList(session.getSnapshot())).toBe(true);
    expect(session.isCurrentConnectionList(old)).toBe(false);
  } finally {
    session.disconnect();
    nextReset.release();
    fixture.release();
    vi.useRealTimers();
  }
});

it("lets STARTED own retry when it supersedes IDLE validation without restarting status", async () => {
  vi.useFakeTimers();
  const fixture = idleRecoveryFixture();
  const { client, session, getVersion, subscribeStatus, subscribeNotifications } = fixture;
  const latest = deferred();
  try {
    await fixture.connect();
    getVersion.mockImplementationOnce(client.getVersion)
      .mockImplementationOnce(async (_, options) => {
        await delay(60_000, options!.signal!);
        return client.getVersion({});
      })
      .mockImplementationOnce(async () => {
        await latest.promise;
        throw new ConnectError("Fixture validation interrupted", Code.Unavailable);
      });
    await fixture.beginFallback();
    const watch = subscribeStatus.mock.calls[1][1]?.signal;
    const confirmation = getVersion.mock.calls[1][1]?.signal;

    fixture.started.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(confirmation?.aborted).toBe(true);
    expect(getVersion).toHaveBeenCalledTimes(3);
    latest.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(watch?.aborted).toBe(false);
    expect(session.getSnapshot().phase).toBe("connected");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(getVersion).toHaveBeenCalledTimes(4);
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(subscribeNotifications).not.toHaveBeenCalled();
    fixture.followup.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(watch?.aborted).toBe(false);
    expect(subscribeNotifications).toHaveBeenCalledTimes(1);
  } finally {
    fixture.disconnect();
    latest.release();
    vi.useRealTimers();
  }
});

it("starts detail on initial connect and keeps a healthy detail open through status recovery", async () => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const session = new InstanceSession({ ...client, subscribeStatus, subscribeNotifications }, defaultProfile);
  try {
    session.setDetailChannel("notifications");
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().loaded.status).toBeFalsy();
    expect(session.getSnapshot().loaded.notifications).toBe(true);
    expect(subscribeNotifications).toHaveBeenCalledTimes(1);
    const detail = subscribeNotifications.mock.calls[0][1]?.signal;

    fixture.initial.release();
    await vi.advanceTimersByTimeAsync(200);
    fixture.lost.release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(session.getSnapshot().phase).toBe("reconnecting");
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(detail?.aborted).toBe(false);

    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", loaded: { notifications: true } });
    expect(detail?.aborted).toBe(false);
    expect(subscribeNotifications).toHaveBeenCalledTimes(1);
  } finally {
    session.disconnect();
    fixture.release();
    vi.useRealTimers();
  }
});

it.each([defaultProfile, mockProfile])("holds a retiring detail retry only for native sessions ($mode)", async (profile) => {
  vi.useFakeTimers();
  const fixture = statusFixture();
  const { client, subscribeStatus } = fixture;
  const detailLost = deferred();
  let details = 0;
  const subscribeUSBIPServerStatus = vi.fn<typeof client.subscribeUSBIPServerStatus>(async function* (_, options) {
    yield create(USBIPServerStatusUpdateSchema);
    if (++details === 1) {
      await detailLost.promise;
      throw new ConnectError("Fixture detail stream interrupted", Code.Unavailable);
    }
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, subscribeStatus, subscribeUSBIPServerStatus }, profile);
  try {
    fixture.initial.release();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(subscribeUSBIPServerStatus).toHaveBeenCalledTimes(1);
    const prior = subscribeUSBIPServerStatus.mock.calls[0][1]?.signal;
    fixture.lost.release();
    detailLost.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(prior?.aborted).toBe(true);
    expect(session.getSnapshot().streamErrors.usbip).toBeTruthy();

    await vi.advanceTimersByTimeAsync(1_100);
    expect(session.getSnapshot().phase).toBe("reconnecting");
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    expect(subscribeUSBIPServerStatus).toHaveBeenCalledTimes(profile.mode === "native" ? 1 : 2);

    fixture.resumed.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", loaded: { usbip: true } });
    expect(subscribeUSBIPServerStatus).toHaveBeenCalledTimes(2);
  } finally {
    session.disconnect();
    detailLost.release();
    fixture.release();
    vi.useRealTimers();
  }
});

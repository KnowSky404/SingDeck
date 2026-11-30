import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { defaultProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import { ServiceStatusSchema, ServiceStatus_Type, StatusSchema, VersionSchema } from "@/proto/daemon/started_service_pb";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const unavailable = () => new ConnectError("Fixture stream interrupted", Code.Unavailable);
const incompatible = () => create(VersionSchema, { version: "1.14.0", apiVersion: 5 });

it("revalidates replacement topology when the lifecycle stream recovers with STARTED", async () => {
  vi.useFakeTimers();
  const client = createMockClient();
  const loseStreams = deferred();
  const recoverService = deferred();
  const finishOlderMetadata = deferred();
  const getVersion = vi.fn(client.getVersion);
  const getDefaultLogLevel = vi.fn(client.getDefaultLogLevel);
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  let statuses = 0;
  let services = 0;
  const session = new InstanceSession({
    ...client, getVersion, getDefaultLogLevel, subscribeNotifications,
    async *subscribeStatus(_, options) {
      yield create(StatusSchema);
      if (++statuses === 1) {
        await loseStreams.promise;
        throw unavailable();
      }
      await delay(60_000, options!.signal!);
    },
    async *subscribeServiceStatus(_, options) {
      if (++services === 1) {
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await loseStreams.promise;
        throw unavailable();
      }
      await recoverService.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(60_000, options!.signal!);
    },
  }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", startedAt: expect.any(BigInt) });
    getVersion.mockClear().mockImplementationOnce(client.getVersion).mockImplementationOnce(async () => incompatible());
    getDefaultLogLevel.mockClear().mockImplementationOnce(async (...args) => {
      await finishOlderMetadata.promise;
      return client.getDefaultLogLevel(...args);
    });

    loseStreams.release();
    await vi.advanceTimersByTimeAsync(0);
    session.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(getDefaultLogLevel).toHaveBeenCalledTimes(1);
    expect(services).toBe(2);
    expect(session.getSnapshot().streamErrors.service).toBeTruthy();

    recoverService.release();
    await vi.advanceTimersByTimeAsync(200);
    finishOlderMetadata.release();
    await vi.advanceTimersByTimeAsync(200);

    expect(subscribeNotifications).not.toHaveBeenCalled();
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().error).toContain("Unsupported API");
    expect(session.signal?.aborted).toBe(true);
  } finally {
    session.disconnect();
    loseStreams.release();
    recoverService.release();
    finishOlderMetadata.release();
    vi.useRealTimers();
  }
});

it.each([false, true])("checks the generation when a queued lifecycle frame invalidates detail (route changes: %s)", async (changeRoute) => {
  vi.useFakeTimers();
  const client = createMockClient();
  const loseStatus = deferred();
  const idle = deferred();
  const status = deferred();
  const getVersion = vi.fn(client.getVersion);
  const subscribeNotifications = vi.fn(client.subscribeNotifications);
  const subscribeConnections = vi.fn(client.subscribeConnections);
  let watches = 0;
  const session = new InstanceSession({
    ...client, getVersion, subscribeNotifications, subscribeConnections,
    async *subscribeStatus(_, options) {
      if (++watches === 1) {
        yield create(StatusSchema);
        await loseStatus.promise;
        throw unavailable();
      }
      await status.promise;
      yield create(StatusSchema);
      await delay(60_000, options!.signal!);
    },
    async *subscribeServiceStatus(_, options) {
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await idle.promise;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.IDLE });
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(60_000, options!.signal!);
    },
  }, defaultProfile);
  let switchOnIdle = changeRoute;
  const unsubscribe = session.subscribe(() => {
    if (switchOnIdle && session.getSnapshot().service?.status === ServiceStatus_Type.IDLE) {
      switchOnIdle = false;
      session.setDetailChannel("connections");
    }
  });
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().phase).toBe("connected");
    subscribeConnections.mockClear();
    getVersion.mockClear().mockImplementationOnce(client.getVersion).mockImplementationOnce(async () => incompatible());

    loseStatus.release();
    await vi.advanceTimersByTimeAsync(0);
    session.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(watches).toBe(2);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(subscribeNotifications).not.toHaveBeenCalled();

    // Queue IDLE behind the recovered status frame and ahead of the detail waiter.
    status.release();
    idle.release();
    await vi.advanceTimersByTimeAsync(200);

    expect(subscribeNotifications).not.toHaveBeenCalled();
    expect(subscribeConnections).not.toHaveBeenCalled();
    expect(session.getSnapshot().detailChannel).toBe(changeRoute ? "connections" : "notifications");
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(session.getSnapshot().error).toContain("Unsupported API");
  } finally {
    unsubscribe();
    session.disconnect();
    loseStatus.release();
    idle.release();
    status.release();
    vi.useRealTimers();
  }
});

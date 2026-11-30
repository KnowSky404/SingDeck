import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { TAILSCALE_ENDPOINT_LIMIT, tailscaleEndpoints } from "@/api/tailscale";
import { defaultProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import {
  ServiceStatusSchema,
  ServiceStatus_Type,
  StatusSchema,
  TailscaleStatusUpdateSchema,
  VersionSchema,
} from "@/proto/daemon/started_service_pb";

it("projects only bounded labels and the pinned backend states", () => {
  const states = [
    "NoState", "InUseOtherUser", "NeedsLogin", "NeedsMachineAuth", "Stopped", "Starting", "Running",
  ];
  const token = "fixed fixture token";
  const endpoints = [
    ...states.map((backendState) => ({ endpointTag: "z".repeat(300), backendState })),
    { endpointTag: encodeURIComponent(token), backendState: "constructor" },
    { endpointTag: "fixed\tfixture   token", backendState: "invalid" },
    { endpointTag: "https://login.invalid/path", backendState: "private unknown state" },
    { endpointTag: "tskey-auth-synthetic-test", backendState: "__proto__" },
    { endpointTag: "lab_tskey-auth-synthetic-test", backendState: "invalid" },
    { endpointTag: "midwordTSKEY-api-synthetic-test", backendState: "invalid" },
    ...Array.from({ length: TAILSCALE_ENDPOINT_LIMIT }, () => ({ endpointTag: "fixture", backendState: "Running" })),
  ];
  const result = tailscaleEndpoints(endpoints, (value) => value.replaceAll(token, "[redacted]"));

  expect(result).toHaveLength(TAILSCALE_ENDPOINT_LIMIT);
  expect(result.slice(0, states.length)).toEqual(states.map((state) => ({ tag: "z".repeat(160), state })));
  expect(result.slice(states.length, states.length + 6)).toEqual(
    Array.from({ length: 6 }, () => ({ tag: "[redacted]", state: "Unknown" })),
  );
});

it("uses one detail slot, drops private fields and late frames, and distinguishes an empty report", async () => {
  vi.useFakeTimers();
  const client = createMockClient();
  const connections = vi.fn(client.subscribeConnections);
  let opens = 0;
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    opens++;
    if (opens === 3) throw new ConnectError("untrusted error detail", Code.Unimplemented);
    yield create(TailscaleStatusUpdateSchema, { endpoints: opens === 1 ? [{
      endpointTag: "fixture-tail",
      backendState: "NeedsLogin",
      stateText: "private state detail",
      authURL: "https://login.invalid/private",
      networkName: "private network",
      magicDNSSuffix: "private.internal",
      self: { hostName: "private self", tailscaleIPs: ["100.64.0.1"] },
      userGroups: [{ displayName: "private account", peers: [{ hostName: "private peer" }] }],
      exitNode: { hostName: "private exit" },
      keyAuth: true,
      canShareFiles: true,
      waitingFileCount: 3,
      receivingFileCount: 4,
      unreadFileCount: 5,
      certDomains: ["private.cert"],
    }] : [] });
    if (opens === 1) {
      await delay(500, new AbortController().signal);
      yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "late", backendState: "Running" }] });
    } else await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, subscribeConnections: connections, subscribeTailscaleStatus: tailscale }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(tailscale).not.toHaveBeenCalled();

    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(connections.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture-tail", state: "NeedsLogin" }]);

    session.setDetailChannel("connections");
    expect(tailscale.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    expect(session.getSnapshot().loaded.connections).toBe(true);

    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().tailscaleEndpoints).toEqual([]);
    expect(session.getSnapshot().capabilities.tailscale.status).toBe("supported");

    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    expect(session.getSnapshot().capabilities.tailscale.status).toBe("unsupported");
    expect(session.getSnapshot().streamErrors.tailscale).not.toContain("untrusted error detail");
    expect(tailscale).toHaveBeenCalledTimes(3);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("clears Tailscale state and aborts the scope when the core stops", async () => {
  vi.useFakeTimers();
  const client = createMockClient();
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "Running" }] });
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({
    ...client,
    async *subscribeServiceStatus(_, options) {
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(900, options!.signal!);
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.IDLE });
      await delay(60_000, options!.signal!);
    },
    subscribeTailscaleStatus: tailscale,
  }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture", state: "Running" }]);

    await vi.advanceTimersByTimeAsync(300);
    expect(tailscale.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot()).toMatchObject({ service: { status: ServiceStatus_Type.IDLE }, loaded: { tailscale: false } });
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  [true, 4], [true, 5], [false, 4], [false, 5],
] as const)("holds Tailscale until recovery validates the API (initial STARTED: %s, recovered API: %s)", async (started, apiVersion) => {
  vi.useFakeTimers();
  const client = createMockClient();
  const initialRequests = Number(started);
  let loseWatch!: () => void;
  const watchLoss = new Promise<void>((resolve) => { loseWatch = resolve; });
  let recoverWatch!: () => void;
  const recovery = new Promise<void>((resolve) => { recoverWatch = resolve; });
  let finishValidation!: () => void;
  const validation = new Promise<void>((resolve) => { finishValidation = resolve; });
  const getVersion = vi.fn(client.getVersion);
  const service = vi.fn(client.subscribeServiceStatus)
    .mockImplementationOnce(async function* () {
      if (started) yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await watchLoss;
      throw new ConnectError("Lifecycle watch interrupted", Code.Unavailable);
    })
    .mockImplementation(async function* (_, options) {
      await recovery;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(60_000, options!.signal!);
    });
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "Running" }] });
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, getVersion, subscribeServiceStatus: service, subscribeTailscaleStatus: tailscale }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(Boolean(session.getSnapshot().tailscaleEndpoints)).toBe(started);
    expect(tailscale).toHaveBeenCalledTimes(initialRequests);

    loseWatch();
    await vi.advanceTimersByTimeAsync(0);
    if (started) expect(tailscale.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    expect(session.getSnapshot().streamErrors.service).toBeTruthy();
    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    expect(tailscale).toHaveBeenCalledTimes(initialRequests);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(service).toHaveBeenCalledTimes(2);
    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    expect(tailscale).toHaveBeenCalledTimes(initialRequests);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    getVersion.mockClear().mockImplementationOnce(async () => {
      await validation;
      return create(VersionSchema, { version: "1.14.0", apiVersion });
    });
    recoverWatch();
    await vi.advanceTimersByTimeAsync(200);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().service?.status).toBe(ServiceStatus_Type.STARTED);
    expect(session.getSnapshot().streamErrors.service).toBeUndefined();
    expect(tailscale).toHaveBeenCalledTimes(initialRequests);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(200);
    expect(tailscale).toHaveBeenCalledTimes(initialRequests);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    finishValidation();
    await vi.advanceTimersByTimeAsync(200);
    expect(getVersion).toHaveBeenCalledTimes(1);
    if (apiVersion === 4) {
      expect(tailscale).toHaveBeenCalledTimes(initialRequests + 1);
      expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture", state: "Running" }]);
    } else {
      expect(session.getSnapshot()).toMatchObject({ phase: "error", loaded: { tailscale: false } });
      session.setDetailChannel("connections");
      session.setDetailChannel("tailscale");
      await vi.advanceTimersByTimeAsync(200);
      expect(tailscale).toHaveBeenCalledTimes(initialRequests);
      expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    }
  } finally {
    loseWatch();
    recoverWatch();
    finishValidation();
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([false, true])("clears a denied Tailscale view before confirming credentials (primary denied: %s)", async (primaryDenied) => {
  vi.useFakeTimers();
  const client = createMockClient();
  const getVersion = vi.fn(client.getVersion);
  let denyDetail!: () => void;
  const detailDenial = new Promise<void>((resolve) => { denyDetail = resolve; });
  let finishConfirmation!: () => void;
  const confirmation = new Promise<void>((resolve) => { finishConfirmation = resolve; });
  let opens = 0;
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    const attempt = ++opens;
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "Running" }] });
    if (attempt === 1) {
      await detailDenial;
      throw new ConnectError("untrusted authentication error", Code.Unauthenticated);
    }
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, getVersion, subscribeTailscaleStatus: tailscale }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(1);

    getVersion.mockClear().mockImplementationOnce(async () => {
      await confirmation;
      if (primaryDenied) throw new ConnectError("untrusted primary authentication error", Code.Unauthenticated);
      return client.getVersion({});
    });
    denyDetail();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "connected", loaded: { tailscale: false } });
    expect(session.getSnapshot().authenticationFailed).toBeFalsy();
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    expect(session.getSnapshot().streamErrors.tailscale).toBeDefined();
    expect(session.getSnapshot().streamErrors.tailscale).not.toContain("untrusted authentication error");
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(getVersion.mock.calls[0]?.[1]?.signal).toBe(session.signal);

    finishConfirmation();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(Boolean(session.getSnapshot().authenticationFailed)).toBe(primaryDenied);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(tailscale).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(300);
    if (primaryDenied) {
      expect(tailscale).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    } else {
      expect(tailscale).toHaveBeenCalledTimes(2);
      expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture", state: "Running" }]);
    }
  } finally {
    denyDetail();
    finishConfirmation();
    session.disconnect();
    vi.useRealTimers();
  }
});

it("withholds Tailscale status while initial service metadata is pending or fails", async () => {
  vi.useFakeTimers();
  const client = createMockClient();
  let finishValidation!: () => void;
  const validation = new Promise<void>((resolve) => { finishValidation = resolve; });
  const getVersion = vi.fn(client.getVersion).mockImplementationOnce(client.getVersion)
    .mockImplementation(async () => {
      await validation;
      throw new ConnectError("untrusted metadata failure", Code.Unavailable);
    });
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "Running" }] });
    await delay(60_000, options!.signal!);
  });
  const profile = { ...defaultProfile, preferences: { ...defaultProfile.preferences, autoReconnect: false } };
  const session = new InstanceSession({ ...client, getVersion, subscribeTailscaleStatus: tailscale }, profile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(tailscale).not.toHaveBeenCalled();
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    finishValidation();
    await vi.advanceTimersByTimeAsync(150);
    expect(tailscale).not.toHaveBeenCalled();
    expect(session.getSnapshot().phase).toBe("error");
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([4, 5])("reopens Tailscale only after compatible runtime revalidation and resumed status (API %s)", async (apiVersion) => {
  vi.useFakeTimers();
  const client = createMockClient();
  let interrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => { interrupt = resolve; });
  let acceptVersion!: () => void;
  const metadata = new Promise<void>((resolve) => { acceptVersion = resolve; });
  let resumeStatus!: () => void;
  const statusFrame = new Promise<void>((resolve) => { resumeStatus = resolve; });
  const getVersion = vi.fn(client.getVersion);
  const subscribeStatus = vi.fn<typeof client.subscribeStatus>(async function* (_, options) {
    await statusFrame;
    yield create(StatusSchema);
    await delay(60_000, options!.signal!);
  }).mockImplementationOnce(async function* () {
    yield create(StatusSchema);
    await interrupted;
    throw new ConnectError("fixture runtime interruption", Code.Unavailable);
  });
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "NeedsLogin" }] });
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, getVersion, subscribeStatus, subscribeTailscaleStatus: tailscale }, defaultProfile);
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    expect(tailscale).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(1);

    getVersion.mockClear().mockImplementationOnce(async () => {
      await metadata;
      return create(VersionSchema, { version: "1.14.0", apiVersion });
    });
    interrupt();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(tailscale.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().phase).toBe("reconnecting");
    session.setDetailChannel("connections");
    session.setDetailChannel("tailscale");
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(tailscale).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();

    acceptVersion();
    await vi.advanceTimersByTimeAsync(200);
    expect(tailscale).toHaveBeenCalledTimes(1);
    resumeStatus();
    await vi.advanceTimersByTimeAsync(200);
    if (apiVersion === 4) {
      expect(tailscale).toHaveBeenCalledTimes(2);
      expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture", state: "NeedsLogin" }]);
    } else {
      expect(session.getSnapshot().phase).toBe("error");
      expect(tailscale).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    }
  } finally {
    session.disconnect();
    interrupt();
    acceptVersion();
    resumeStatus();
    vi.useRealTimers();
  }
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

it.each([4, 5])("revalidates again when a lifecycle gap supersedes pending runtime metadata (API %s)", async (apiVersion) => {
  vi.useFakeTimers();
  const client = createMockClient();
  const statusLoss = gate();
  const serviceLoss = gate();
  const olderLogLevel = gate();
  const newVersion = gate();
  const getVersion = vi.fn(client.getVersion);
  const getDefaultLogLevel = vi.fn(client.getDefaultLogLevel);
  const subscribeStatus = vi.fn(client.subscribeStatus).mockImplementationOnce(async function* () {
    yield create(StatusSchema);
    await statusLoss.promise;
    throw new ConnectError("fixture runtime interruption", Code.Unavailable);
  });
  const subscribeServiceStatus = vi.fn(client.subscribeServiceStatus).mockImplementationOnce(async function* () {
    yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
    await serviceLoss.promise;
    throw new ConnectError("fixture lifecycle interruption", Code.Unavailable);
  });
  const tailscale = vi.fn<typeof client.subscribeTailscaleStatus>(async function* (_, options) {
    yield create(TailscaleStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", backendState: "NeedsLogin" }] });
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({
    ...client, getVersion, getDefaultLogLevel, subscribeStatus, subscribeServiceStatus, subscribeTailscaleStatus: tailscale,
  }, defaultProfile);
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    expect(tailscale).toHaveBeenCalledTimes(1);

    getVersion.mockClear().mockImplementationOnce(client.getVersion).mockImplementationOnce(async () => {
      await newVersion.promise;
      return create(VersionSchema, { version: "1.14.0", apiVersion });
    });
    getDefaultLogLevel.mockClear().mockImplementationOnce(async (_, options) => {
      await olderLogLevel.promise;
      return client.getDefaultLogLevel({}, options);
    });
    statusLoss.release();
    await vi.advanceTimersByTimeAsync(1_150);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(getDefaultLogLevel).toHaveBeenCalledTimes(1);
    const oldMetadata = getDefaultLogLevel.mock.calls[0][1]?.signal;
    expect(tailscale.mock.calls[0][1]?.signal?.aborted).toBe(true);

    serviceLoss.release();
    await vi.advanceTimersByTimeAsync(1_150);
    expect(subscribeServiceStatus).toHaveBeenCalledTimes(2);
    olderLogLevel.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(tailscale).toHaveBeenCalledTimes(1);
    expect(oldMetadata?.aborted).toBe(true);
    expect(getVersion).toHaveBeenCalledTimes(2);

    newVersion.release();
    await vi.advanceTimersByTimeAsync(200);
    if (apiVersion === 4) {
      expect(tailscale).toHaveBeenCalledTimes(2);
      expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "fixture", state: "NeedsLogin" }]);
    } else {
      expect(tailscale).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot().phase).toBe("error");
      expect(session.getSnapshot().tailscaleEndpoints).toBeUndefined();
    }
  } finally {
    session.disconnect();
    statusLoss.release();
    serviceLoss.release();
    olderLogLevel.release();
    newVersion.release();
    vi.useRealTimers();
  }
});

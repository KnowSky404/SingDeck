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
import { EmptySchema } from "@bufbuild/protobuf/wkt";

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

function fileCapableEndpoint(endpointTag: string, unreadFileCount: number) {
  return { endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount };
}

it("projects only valid unread counts for bounded, unambiguous file-capable endpoints", () => {
  const composed = "caf\u00e9";
  const register = vi.fn(() => 7);
  const endpoints = [
    fileCapableEndpoint("available", 0),
    fileCapableEndpoint("full", 0x7fffffff),
    ...[-1, NaN, Infinity, 0.5, 0x80000000].map((count, index) => fileCapableEndpoint(`invalid-${index}`, count)),
    { ...fileCapableEndpoint("stopped", 1), backendState: "Stopped" },
    { ...fileCapableEndpoint("no-file-capability", 1), canShareFiles: false },
    ...["", " trimmed", "x".repeat(161), "bad\u202etag", "tskey-auth-fixture", "fixture%20token",
      "duplicate", "duplicate", "same label", "same  label", composed, composed.normalize("NFD")]
      .map((tag) => fileCapableEndpoint(tag, 1)),
  ];
  const redact = (text: string) => text.replaceAll("fixture token", "[redacted]");
  const rows = tailscaleEndpoints(endpoints, redact, register);
  expect(rows.slice(0, 2)).toEqual([
    { tag: "available", state: "Running", unreadFileCount: 0 },
    { tag: "full", state: "Running", unreadFileCount: 0x7fffffff, taildropReadTarget: 7 },
  ]);
  expect(rows.slice(2).every((row) => row.unreadFileCount === undefined && row.taildropReadTarget === undefined))
    .toBe(true);
  expect(register.mock.calls).toEqual([["available", 0], ["full", 0x7fffffff]]);

  register.mockClear();
  const bounded = Array.from({ length: TAILSCALE_ENDPOINT_LIMIT }, (_, index) => fileCapableEndpoint(`endpoint-${index}`, 3));
  expect(tailscaleEndpoints(bounded, redact, register).at(-1)).toMatchObject({ unreadFileCount: 3, taildropReadTarget: 7 });
  register.mockClear();
  const truncated = tailscaleEndpoints([...bounded, bounded[0]], redact, register);
  expect(truncated).toHaveLength(TAILSCALE_ENDPOINT_LIMIT);
  expect(truncated[0]).toEqual({ tag: "endpoint-0", state: "Running" });
  expect(register).not.toHaveBeenCalled();
});

type MarkInboxRead = ReturnType<typeof createMockClient>["markTaildropInboxRead"];
const englishUnnamedHeading = () => "Unnamed endpoint";

function observeTaildropUnread(mark: MarkInboxRead, secret = "") {
  let endpoints = [fileCapableEndpoint("receiver-a", 1), fileCapableEndpoint("receiver-b", 2)];
  let reports = gate();
  const mock = createMockClient();
  const tailscale = vi.fn<typeof mock.subscribeTailscaleStatus>(async function* (_, options) {
    const signal = options!.signal!;
    const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    while (!signal.aborted) {
      const next = reports.promise;
      yield create(TailscaleStatusUpdateSchema, { endpoints });
      await Promise.race([next, stopped]);
    }
  });
  const markRead = vi.fn(mark);
  const session = new InstanceSession({ ...mock, subscribeTailscaleStatus: tailscale, markTaildropInboxRead: markRead }, defaultProfile, secret);
  const report = (rows: typeof endpoints) => {
    const previous = reports;
    reports = gate();
    endpoints = rows;
    previous.release();
  };
  const readTarget = () => session.getSnapshot().tailscaleEndpoints?.[0]?.taildropReadTarget;
  return { session, tailscale, markRead, report, readTarget };
}

it.each([true, false])("requires both acknowledgement and a fresh subscribed zero (zero first: %s)", async (zeroFirst) => {
  vi.useFakeTimers();
  const ack = gate();
  const { session, tailscale, markRead, report, readTarget } = observeTaildropUnread(async () => {
    await ack.promise;
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const target = readTarget()!;
    await expect(session.markTaildropInboxRead(target, 2, englishUnnamedHeading)).resolves.toBe("stale");
    expect(markRead).not.toHaveBeenCalled();

    report([fileCapableEndpoint("receiver-a", 1), fileCapableEndpoint("receiver-b", 2)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(readTarget()).toBe(target);

    const finished = vi.fn();
    const action = session.markTaildropInboxRead(target, 1, englishUnnamedHeading).then(finished);
    expect(markRead).toHaveBeenCalledExactlyOnceWith({ endpointTag: "receiver-a" }, {
      signal: expect.any(AbortSignal),
      timeoutMs: 5000,
    });
    await expect(session.markTaildropInboxRead(target, 1, englishUnnamedHeading)).resolves.toBe("unavailable");
    expect(session.getSnapshot().tailscaleEndpoints?.[0]?.unreadFileCount).toBe(1);

    const zero = () => report([fileCapableEndpoint("receiver-a", 0), fileCapableEndpoint("receiver-b", 2)]);
    if (zeroFirst) zero();
    else ack.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(finished).not.toHaveBeenCalled();
    expect(session.getSnapshot().tailscaleEndpoints?.[0]?.unreadFileCount).toBe(zeroFirst ? 0 : 1);

    if (zeroFirst) ack.release();
    else zero();
    await vi.advanceTimersByTimeAsync(150);
    await action;
    expect(finished).toHaveBeenCalledExactlyOnceWith("read");
    expect(session.getSnapshot().tailscaleEndpoints).toMatchObject([
      { unreadFileCount: 0 }, { unreadFileCount: 2 },
    ]);
    await expect(session.markTaildropInboxRead(target, 1, englishUnnamedHeading)).resolves.toBe("stale");
    expect(tailscale).toHaveBeenCalledTimes(1);
    expect(markRead).toHaveBeenCalledTimes(1);
  } finally {
    session.disconnect();
    ack.release();
    vi.useRealTimers();
  }
});

it("rejects an old confirmation after another client clears unread or the detail scope is replaced", async () => {
  vi.useFakeTimers();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const target = readTarget()!;
    report([fileCapableEndpoint("receiver-a", 2)]);
    await vi.advanceTimersByTimeAsync(150);
    const changed = readTarget()!;
    expect(changed).toBeGreaterThan(target);
    await expect(session.markTaildropInboxRead(target, 1, englishUnnamedHeading)).resolves.toBe("stale");

    report([fileCapableEndpoint("receiver-a", 0)]);
    // The latest frame invalidates the target before the coalesced render publishes zero.
    await vi.advanceTimersByTimeAsync(0);
    expect(readTarget()).toBe(changed);
    await expect(session.markTaildropInboxRead(changed, 2, englishUnnamedHeading)).resolves.toBe("stale");

    report([fileCapableEndpoint("receiver-a", 1)]);
    await vi.advanceTimersByTimeAsync(150);
    const next = readTarget()!;
    expect(next).toBeGreaterThan(target);
    session.setDetailChannel("connections");
    await expect(session.markTaildropInboxRead(next, 1, englishUnnamedHeading)).resolves.toBe("unavailable");
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    expect(readTarget()).toBeGreaterThan(next);
    await expect(session.markTaildropInboxRead(next, 1, englishUnnamedHeading)).resolves.toBe("stale");
    expect(markRead).not.toHaveBeenCalled();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("revokes a mark-read target as soon as its label reflects newly observed private identity", async () => {
  vi.useFakeTimers();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const target = readTarget()!;
    expect(target).toBeGreaterThan(0);

    const reflected = { ...fileCapableEndpoint("receiver-a", 1), self: { stableID: "receiver-a" } };
    report([reflected]);
    await vi.advanceTimersByTimeAsync(0);
    expect(readTarget()).toBe(target);
    await expect(session.markTaildropInboxRead(target, 1, englishUnnamedHeading)).resolves.toBe("stale");
    expect(markRead).not.toHaveBeenCalled();

    report([fileCapableEndpoint("receiver-a", 1)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().tailscaleEndpoints).toEqual([{ tag: "[redacted]", state: "Running" }]);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  ["Unnamed endpoint", "Unnamed  endpoint", ""],
  ["未命名端点", "未命名端点", "\uFE0F"],
])("checks pending and published status rows against the %s fallback before marking", async (fallback, ownerTag, rawUnnamed) => {
  vi.useFakeTimers();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const owner = fileCapableEndpoint(ownerTag, 1);
    const unnamed = { ...fileCapableEndpoint(rawUnnamed, 0), backendState: "NeedsLogin", canShareFiles: false };
    report([owner]);
    await vi.advanceTimersByTimeAsync(150);
    const target = readTarget()!;
    expect(target).toBeGreaterThan(0);

    report([owner, unnamed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(1);
    await expect(session.markTaildropInboxRead(target, 1, () => fallback)).resolves.toBe("stale");
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(2);

    report([owner]);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(2);
    await expect(session.markTaildropInboxRead(target, 1, () => fallback)).resolves.toBe("stale");
    expect(markRead).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);

    const requested = session.markTaildropInboxRead(target, 1, () => fallback);
    expect(markRead).toHaveBeenCalledExactlyOnceWith({ endpointTag: ownerTag }, {
      signal: expect.any(AbortSignal), timeoutMs: 5000,
    });
    report([{ ...owner, unreadFileCount: 0 }, unnamed]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(requested).resolves.toBe("unconfirmed");
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(true);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("redacts the effective Bearer and its rendered aliases before admitting mark-read targets", async () => {
  vi.useFakeTimers();
  const effective = " fleet-alpha\u00A0\u00A0private-beta";
  const { session, markRead, report } = observeTaildropUnread(async () => create(EmptySchema), `${effective} \t`);
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const rendered = "fleet-alpha private-beta";
    const encoded = encodeURIComponent(rendered);
    const aliases = [
      `diagnostic:${effective}:view`,
      `diagnostic ${rendered} view`,
      "diagnostic fleet-alpha \u00A0 private-beta view",
      encodeURIComponent(`diagnostic ${rendered} view`),
      encodeURIComponent(encodeURIComponent("fleet-\u001b[31malpha \u034Fprivate-beta\u001b[0m")),
      ...["%\u034F20", "%2\u034F0", "%2\u001b[31m0", "%2\u00000"].map((escape) =>
        encodeURIComponent(encoded.replace("%20", escape))),
    ];
    const safe = fileCapableEndpoint("fleet-alpha public-zone", 1);
    report([...aliases.map((alias) => fileCapableEndpoint(alias, 1)), safe]);
    await vi.advanceTimersByTimeAsync(150);
    const rows = session.getSnapshot().tailscaleEndpoints!;
    expect(rows.slice(0, -1)).toEqual(aliases.map(() => ({ tag: "[redacted]", state: "Running" })));
    expect(rows.at(-1)).toMatchObject({ tag: safe.endpointTag, unreadFileCount: 1, taildropReadTarget: expect.any(Number) });
    const requested = session.markTaildropInboxRead(rows.at(-1)!.taildropReadTarget!, 1, englishUnnamedHeading);
    expect(markRead).toHaveBeenCalledExactlyOnceWith({ endpointTag: safe.endpointTag }, {
      signal: expect.any(AbortSignal), timeoutMs: 5000,
    });
    report([{ ...safe, unreadFileCount: 0 }]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(requested).resolves.toBe("read");
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  ["Unnamed endpoint", "read"],
  ["未命名端点", "unconfirmed"],
])("uses the current locale for a held Mark on %s when zero arrives before acknowledgment", async (tag, outcome) => {
  vi.useFakeTimers();
  const ack = gate();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => {
    await ack.promise;
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const owner = fileCapableEndpoint(tag, 1);
    report([owner]);
    await vi.advanceTimersByTimeAsync(150);
    let heading = "Unnamed endpoint";
    const settled = vi.fn();
    const pending = session.markTaildropInboxRead(readTarget()!, 1, () => heading).then(settled);
    expect(markRead).toHaveBeenCalledOnce();

    heading = "未命名端点";
    const unnamed = { ...fileCapableEndpoint("", 0), backendState: "NeedsLogin", canShareFiles: false };
    report([{ ...owner, unreadFileCount: 0 }, unnamed]);
    await vi.advanceTimersByTimeAsync(150);
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(outcome !== "read");
    expect(settled).not.toHaveBeenCalled();
    ack.release();
    await pending;
    expect(settled).toHaveBeenCalledExactlyOnceWith(outcome);
  } finally {
    session.disconnect();
    ack.release();
    vi.useRealTimers();
  }
});

it("aborts an owned Mark on locale commit even if the pending collision never publishes", async () => {
  vi.useFakeTimers();
  const ack = gate();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => {
    await ack.promise;
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const owner = fileCapableEndpoint("未命名端点", 1);
    report([owner]);
    await vi.advanceTimersByTimeAsync(150);
    let heading = "Unnamed endpoint";
    const action = session.markTaildropInboxRead(readTarget()!, 1, () => heading);
    expect(markRead).toHaveBeenCalledOnce();

    const unnamed = { ...fileCapableEndpoint("", 0), backendState: "NeedsLogin", canShareFiles: false };
    report([owner, unnamed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(1);
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(false);
    heading = "未命名端点";
    expect(session.hasCurrentUnnamedTailscaleHeadingCollision(owner.endpointTag, heading)).toBe(true);
    session.revalidateTailscaleActionHeadings();
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(true);

    report([{ ...owner, unreadFileCount: 0 }]);
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().tailscaleEndpoints).toHaveLength(1);
    ack.release();
    await expect(action).resolves.toBe("unconfirmed");
  } finally {
    session.disconnect();
    ack.release();
    vi.useRealTimers();
  }
});

it("treats an acknowledged operation without zero as unconfirmed and drops an ambiguous target in flight", async () => {
  vi.useFakeTimers();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const target = readTarget()!;
    const action = session.markTaildropInboxRead(target, 1, englishUnnamedHeading);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(action).resolves.toBe("unconfirmed");
    expect(session.getSnapshot().tailscaleEndpoints?.[0]?.unreadFileCount).toBe(1);
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(true);

    const interrupted = session.markTaildropInboxRead(target, 1, englishUnnamedHeading);
    report([fileCapableEndpoint("receiver-a", 1), fileCapableEndpoint("receiver-a", 0)]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(interrupted).resolves.toBe("unconfirmed");
    expect(markRead.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(readTarget()).toBeUndefined();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("aborts the pending unary on route exit and cannot confirm from a later visit", async () => {
  vi.useFakeTimers();
  const { session, markRead, report, readTarget } = observeTaildropUnread(async (_, options) => {
    await delay(60_000, options!.signal!);
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    const action = session.markTaildropInboxRead(readTarget()!, 1, englishUnnamedHeading);
    session.setDetailChannel("connections");
    expect(markRead.mock.calls[0][1]?.signal?.aborted).toBe(true);
    report([fileCapableEndpoint("receiver-a", 0)]);
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(150);
    await expect(action).resolves.toBe("unconfirmed");
    expect(session.getSnapshot().tailscaleEndpoints?.[0]?.unreadFileCount).toBe(0);
    expect(markRead).toHaveBeenCalledOnce();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  [Code.Unimplemented, "unavailable"],
  [Code.PermissionDenied, "unavailable"],
  [Code.DeadlineExceeded, "unconfirmed"],
  [Code.Internal, "failed"],
] as const)("returns a fixed outcome on unary error %s and retains the subscribed count", async (code, outcome) => {
  vi.useFakeTimers();
  const { session, markRead, readTarget } = observeTaildropUnread(async () => {
    throw new ConnectError("private endpoint returned by core", code);
  });
  try {
    session.connect();
    session.setDetailChannel("tailscale");
    await vi.advanceTimersByTimeAsync(500);
    await expect(session.markTaildropInboxRead(readTarget()!, 1, englishUnnamedHeading)).resolves.toBe(outcome);
    expect(markRead).toHaveBeenCalledOnce();
    expect(session.getSnapshot().tailscaleEndpoints?.[0]?.unreadFileCount).toBe(1);
    expect(JSON.stringify(session.getSnapshot().streamErrors)).not.toContain("private endpoint");
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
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

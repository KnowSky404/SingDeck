import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectionTrafficWindow } from "@/api/connection-traffic";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { CONNECTION_LIMIT, hasCurrentConnections } from "@/api/state";
import { mockProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import {
  ConnectionEventsSchema,
  ConnectionEventSchema,
  ConnectionEventType,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedAtSchema,
  StatusSchema,
} from "@/proto/daemon/started_service_pb";

const sessions: InstanceSession[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const session of sessions.splice(0)) session.disconnect();
  vi.useRealTimers();
});

function connect(client: ReturnType<typeof createMockClient>, marker?: string) {
  const session = new InstanceSession(client, mockProfile, marker);
  sessions.push(session);
  session.connect();
  return session;
}

function baseline(uplinkTotal: bigint, outbound: string, domain = "example.test") {
  return create(ConnectionEventsSchema, {
    reset: true,
    events: [{ id: "live", connection: { id: "live", uplinkTotal, outbound, domain } }],
  });
}

function delta(uplinkDelta: bigint, id = "live") {
  return create(ConnectionEventsSchema, {
    events: [{ type: ConnectionEventType.CONNECTION_EVENT_UPDATE, id, uplinkDelta }],
  });
}

it("retains measured bytes across route suspension and discards frames from the replaced scope", async () => {
  const client = createMockClient();
  const marker = ["fixture", "private"].join("+");
  let scopes = 0;
  vi.spyOn(client, "subscribeConnections").mockImplementation(async function* (_, options) {
    const scope = ++scopes;
    const signal = options!.signal!;
    const reset = baseline(BigInt(scope) * 100n, `route-${scope}`, encodeURIComponent(encodeURIComponent(marker)));
    reset.events[0].connection!.inbound = marker;
    yield reset;
    await delay(200, signal);
    yield delta(BigInt(scope) * 3n);
    // A producer can already have a frame pending when the caller aborts it.
    await delay(1500, scope === 1 ? new AbortController().signal : signal);
    yield delta(10_000n);
    await delay(60_000, signal);
  });

  const session = connect(client, `${marker} \t`);
  await vi.advanceTimersByTimeAsync(350);
  const before = session.getSnapshot().connectionTraffic;
  expect(before.samples).toMatchObject([{ uplink: 3n, attribution: { domain: "[redacted]", inbound: "[redacted]" } }]);

  session.setInventoryEnabled(true);
  await vi.advanceTimersByTimeAsync(1100);
  const since = Date.now() - 100;
  expect(connectionTrafficWindow(session.getSnapshot().connectionTraffic, since)).toMatchObject({
    incomplete: true, samples: [],
  });
  session.setInventoryEnabled(false);
  await vi.advanceTimersByTimeAsync(500);
  const resumed = session.getSnapshot().connectionTraffic;
  expect(scopes).toBe(2);
  expect(resumed.observedTotal.uplink).toBe(9n);
  expect(resumed.interrupted).toBe(false);
  expect(connectionTrafficWindow(resumed, since).incomplete).toBe(true);
  expect(before.samples).toHaveLength(1);
  expect(connectionTrafficWindow(resumed, resumed.lastGapAt! + 1)).toMatchObject({
    incomplete: false,
    samples: [{ uplink: 6n, attribution: { outbound: "route-2" } }],
  });

  session.disconnect();
  session.connect();
  await vi.advanceTimersByTimeAsync(150);
  expect(session.getSnapshot().connectionTraffic.observedTotal.uplink).toBe(0n);
  expect(session.getSnapshot().connectionTraffic.samples).toEqual([]);
});

it.each(["status", "service", "connections"] as const)("re-baselines after a %s stream outage", async (channel) => {
  const client = createMockClient();
  if (channel === "status") {
    let statusScopes = 0;
    vi.spyOn(client, "subscribeStatus").mockImplementation(async function* (_, options) {
      const signal = options!.signal!;
      const initial = ++statusScopes === 1;
      const total = initial ? 100n : 100_000n;
      yield create(StatusSchema, { trafficAvailable: true, uplinkTotal: total });
      await delay(200, signal);
      yield create(StatusSchema, { trafficAvailable: true, uplink: 77n, uplinkTotal: total + 77n });
      await delay(initial ? 200 : 60_000, signal);
      throw new ConnectError("fixture outage", Code.Unavailable);
    });
  }
  if (channel === "service") {
    let serviceScopes = 0;
    vi.spyOn(client, "subscribeServiceStatus").mockImplementation(async function* (_, options) {
      const initial = ++serviceScopes === 1;
      yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
      await delay(initial ? 400 : 60_000, options!.signal!);
      throw new ConnectError("fixture outage", Code.Unavailable);
    });
  }
  let connectionScopes = 0;
  vi.spyOn(client, "subscribeConnections").mockImplementation(async function* (_, options) {
    const scope = ++connectionScopes;
    const signal = options!.signal!;
    const reset = baseline(BigInt(scope) * 1_000n, `route-${scope}`);
    if (scope === 1) reset.events.push(create(ConnectionEventSchema, {
      id: "archived", connection: { id: "archived", closedAt: 1n },
    }));
    yield reset;
    await delay(200, signal);
    yield delta(BigInt(scope) * 2n);
    if (scope === 1) {
      await delay(200, signal);
      if (channel === "connections") throw new ConnectError("fixture outage", Code.Unavailable);
      await delay(250, signal);
      yield delta(80_000n);
    }
    await delay(60_000, signal);
  });

  const session = connect(client);
  await vi.advanceTimersByTimeAsync(1000);
  const gap = session.getSnapshot();
  expect(gap.streamErrors[channel]).toBeDefined();
  expect(gap.connectionTraffic.interrupted).toBe(true);
  expect(gap.connectionTraffic.observedTotal.uplink).toBe(2n);
  await vi.advanceTimersByTimeAsync(750);
  const resumed = session.getSnapshot();
  expect(connectionScopes).toBe(2);
  expect(resumed.streamErrors[channel]).toBeUndefined();
  expect(resumed.connectionTraffic.observedTotal.uplink).toBe(6n);
  expect(resumed.connectionTraffic.interrupted).toBe(false);
  expect(resumed.connections.has("archived")).toBe(channel === "status");
  if (channel === "status") {
    expect(resumed.runtime.samples.map(({ up, gapBefore }) => [up, gapBefore]))
      .toEqual([[undefined, false], [77, false], [undefined, true], [77, false]]);
    expect(resumed.status?.uplinkTotal).toBe(100_077n);
  }
});

it("keeps cached rows non-current until the same-core replacement subscription resets", async () => {
  const client = createMockClient();
  const closeConnection = vi.spyOn(client, "closeConnection");
  const closeAllConnections = vi.spyOn(client, "closeAllConnections");
  vi.spyOn(client, "getStartedAt").mockResolvedValue(create(StartedAtSchema, { startedAt: 1n }));
  let statusScopes = 0;
  vi.spyOn(client, "subscribeStatus").mockImplementation(async function* (_, options) {
    yield create(StatusSchema);
    if (++statusScopes === 1) {
      await delay(400, options!.signal!);
      throw new ConnectError("fixture outage", Code.Unavailable);
    }
    await delay(60_000, options!.signal!);
  });
  let connectionScopes = 0;
  let releaseReset!: () => void;
  const resetGate = new Promise<void>((resolve) => { releaseReset = resolve; });
  vi.spyOn(client, "subscribeConnections").mockImplementation(async function* (_, options) {
    if (++connectionScopes === 1) {
      const reset = baseline(10n, "old-route");
      reset.events.push(create(ConnectionEventSchema, {
        id: "archived", connection: { id: "archived", closedAt: 1n },
      }));
      yield reset;
    } else {
      yield delta(999n);
      await resetGate;
      yield baseline(100n, "new-route");
    }
    await delay(60_000, options!.signal!);
  });

  const session = connect(client);
  await vi.advanceTimersByTimeAsync(250);
  const before = session.getSnapshot();
  expect(hasCurrentConnections(before)).toBe(true);
  expect(session.isCurrentConnectionList(before)).toBe(true);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(connectionScopes).toBe(2);
  const waiting = session.getSnapshot();
  expect(waiting.serviceActionsReady).toBe(true);
  expect(hasCurrentConnections(waiting)).toBe(false);
  expect(session.isCurrentConnectionList(before)).toBe(false);
  expect(waiting.connections.get("live")).toMatchObject({ outbound: "old-route", uplinkTotal: 10n });
  expect(waiting.connections.has("archived")).toBe(true);
  await expect(session.closeConnection("live")).rejects.toMatchObject({ code: Code.Unavailable });
  await expect(session.closeAllConnections()).rejects.toThrow();
  await expect(session.closeConnectionBatch({
    ids: ["live"],
    topologyGeneration: waiting.topologyGeneration,
    connectionGeneration: waiting.connectionGeneration,
  })).resolves.toMatchObject({ unsent: 1, acknowledged: 0 });
  expect(closeConnection).not.toHaveBeenCalled();
  expect(closeAllConnections).not.toHaveBeenCalled();

  releaseReset();
  await vi.advanceTimersByTimeAsync(150);
  const resumed = session.getSnapshot();
  expect(hasCurrentConnections(resumed)).toBe(true);
  expect(session.isCurrentConnectionList(before)).toBe(false);
  expect(session.isCurrentConnectionList(resumed)).toBe(true);
  expect(resumed.connectionGeneration).toBe(before.connectionGeneration + 1);
  expect(resumed.connections.get("live")).toMatchObject({ outbound: "new-route", uplinkTotal: 100n });
  expect(resumed.connections.has("archived")).toBe(true);
  expect(resumed.connectionTraffic.observedTotal.uplink).toBe(0n);
});

it("requires a new baseline across a reported core restart", async () => {
  const client = createMockClient();
  let boot = 1n;
  vi.spyOn(client, "getStartedAt").mockImplementation(async () => create(StartedAtSchema, { startedAt: boot }));
  vi.spyOn(client, "subscribeServiceStatus").mockImplementation(async function* (_, options) {
    const signal = options!.signal!;
    yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
    await delay(400, signal);
    yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STOPPING });
    await delay(600, signal);
    boot = 2n;
    yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
    await delay(60_000, signal);
  });
  vi.spyOn(client, "subscribeConnections").mockImplementation(async function* (_, options) {
    const signal = options!.signal!;
    const startedAt = boot;
    yield baseline(startedAt * 2_000n, `boot-${startedAt}`);
    await delay(200, signal);
    yield delta(startedAt * 4n);
    await delay(60_000, signal);
  });

  const session = connect(client);
  await vi.advanceTimersByTimeAsync(750);
  const stopped = session.getSnapshot();
  expect(stopped.service?.status).toBe(ServiceStatus_Type.STOPPING);
  expect(stopped.connectionTraffic.interrupted).toBe(true);
  expect(stopped.connectionTraffic.observedTotal.uplink).toBe(4n);
  await vi.advanceTimersByTimeAsync(650);
  const restarted = session.getSnapshot();
  expect(restarted.runtime.lastBoot).toBe(2n);
  expect(restarted.connectionTraffic).toMatchObject({
    interrupted: false,
    observedTotal: { uplink: 12n },
    samples: [{ uplink: 4n, attribution: { outbound: "boot-1" } }, { uplink: 8n, attribution: { outbound: "boot-2" } }],
  });
});

it("counts reported updates even when displayed connection rows have been evicted", async () => {
  const client = createMockClient();
  vi.spyOn(client, "subscribeConnections").mockImplementation(async function* (_, options) {
    yield create(ConnectionEventsSchema, {
      reset: true,
      events: Array.from({ length: CONNECTION_LIMIT + 1 }, (_, index) => ({
        id: `id-${index}`, connection: { id: `id-${index}` },
      })),
    });
    yield delta(11n, "id-0");
    await delay(60_000, options!.signal!);
  });
  const session = connect(client);
  await vi.advanceTimersByTimeAsync(250);
  const snapshot = session.getSnapshot();
  expect(snapshot.connections.has("id-0")).toBe(false);
  expect(snapshot.connectionOverflow).toBe(true);
  expect(snapshot.connectionTraffic.samples).toMatchObject([{ uplink: 11n, attribution: null }]);
});

import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { connectionTrafficWindow, ConnectionTrafficModel } from "@/api/connection-traffic";
import { CONNECTION_LIMIT } from "@/api/state";
import {
  ConnectionEventSchema,
  ConnectionEventsSchema,
  ConnectionEventType,
  ConnectionSchema,
} from "@/proto/daemon/started_service_pb";

const {
  CONNECTION_EVENT_NEW: NEW,
  CONNECTION_EVENT_UPDATE: UPDATE,
  CONNECTION_EVENT_CLOSED: CLOSED,
} = ConnectionEventType;

type Event = MessageInitShape<typeof ConnectionEventSchema>;
type Connection = MessageInitShape<typeof ConnectionSchema>;

function consume(model: ConnectionTrafficModel, time: number, events: Event[], reset = false) {
  model.consume(create(ConnectionEventsSchema, { events, reset }), time);
}

function windowFor(model: ConnectionTrafficModel, since: number) {
  return connectionTrafficWindow(model.snapshot(), since);
}

function opened(id: string, connection: Connection = {}): Event {
  return { type: NEW, id, connection: { id, ...connection } };
}

function updated(id: string, uplinkDelta: bigint, downlinkDelta: bigint): Event {
  return { type: UPDATE, id, uplinkDelta, downlinkDelta };
}

function closed(id: string, connection?: Connection): Event {
  return { type: CLOSED, id, connection: connection && { id, ...connection } };
}

describe("per-connection traffic accounting", () => {
  it("credits only measured deltas and the uncounted closing remainder, once per connection", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    const baseline = 9_007_199_254_740_999n;
    const delta = 9_007_199_254_741_111n;
    consume(traffic, 100, [
      opened("live", {
        domain: "example.test",
        processInfo: { processId: 37, processPath: "/app" },
        inbound: "mixed",
        outbound: "direct",
        chainList: ["direct", "Europe", "auto"],
        rule: "local",
        protocol: "tls",
        network: "tcp",
        ipVersion: 6,
        user: "guest",
        uplinkTotal: baseline,
        downlinkTotal: 70n,
      }),
      opened("historical", { closedAt: 35n, uplinkTotal: 4_000n, downlinkTotal: 50n }),
    ], true);
    expect(windowFor(traffic, 100)).toEqual({
      observedTotal: { uplink: 0n, downlink: 0n },
      samples: [],
      historyTruncated: false,
      incomplete: false,
    });
    consume(traffic, 130, [updated("live", delta, 11n)]);
    // A duplicate NEW must not replace the baseline after a measured delta.
    consume(traffic, 140, [opened("live", { uplinkTotal: baseline, downlinkTotal: 70n })]);
    const final = closed("live", { uplinkTotal: baseline + delta + 5n, downlinkTotal: 88n });
    consume(traffic, 150, [final]);
    expect(windowFor(traffic, 100)).toMatchObject({
      observedTotal: { uplink: delta + 5n, downlink: 18n },
      samples: [
        {
          observedAt: 130,
          uplink: delta,
          downlink: 11n,
          attribution: {
            domain: "example.test", process: "app", inbound: "mixed", outbound: "direct",
            rule: "local", protocol: "tls", network: "tcp", ipVersion: 6, user: "guest",
          },
        },
        { observedAt: 150, uplink: 5n, downlink: 7n, attribution: { outbound: "direct" } },
      ],
      incomplete: false,
    });
    consume(traffic, 160, [final]);
    expect(windowFor(traffic, 100)).toMatchObject({
      observedTotal: { uplink: delta + 5n, downlink: 18n },
      incomplete: false,
    });
    expect(windowFor(traffic, 151)).toMatchObject({ samples: [], incomplete: false });
  });

  it("distinguishes an unknown close from a replay of a closed snapshot row", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [opened("historical", { closedAt: 1n, uplinkTotal: 30n })], true);
    consume(traffic, 2, [closed("historical", { uplinkTotal: 30n })]);
    expect(windowFor(traffic, 2)).toMatchObject({ samples: [], incomplete: false });

    consume(traffic, 3, [closed("unknown", { uplinkTotal: 20n })]);
    expect(windowFor(traffic, 3)).toMatchObject({ samples: [], incomplete: true });
    consume(traffic, 4, [closed("unknown", { uplinkTotal: 20n })]);
    expect(windowFor(traffic, 4)).toMatchObject({ samples: [], incomplete: false });

    consume(traffic, 5, [opened("historical", { uplinkTotal: 100n })], true);
    consume(traffic, 6, [closed("historical", { uplinkTotal: 103n })]);
    expect(windowFor(traffic, 6)).toMatchObject({ samples: [{ uplink: 3n }], incomplete: false });
  });

  it("bounds settled IDs and treats a close outside that retention scope as unknown", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [], true);
    consume(traffic, 2, Array.from({ length: CONNECTION_LIMIT + 1 }, (_, index) => closed(`closed-${index}`)));
    consume(traffic, 3, [closed(`closed-${CONNECTION_LIMIT}`)]);
    expect(windowFor(traffic, 3)).toMatchObject({ samples: [], incomplete: false });
    consume(traffic, 4, [closed("closed-0")]);
    expect(windowFor(traffic, 4)).toMatchObject({ samples: [], incomplete: true });
  });

  it("starts a new baseline on reset without backfilling the gap or discarding measured totals", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 10, [opened("same", { uplinkTotal: 10n })], true);
    consume(traffic, 12, [updated("same", 7n, 0n)]);
    consume(traffic, 20, [opened("same", { uplinkTotal: 200n })], true);
    consume(traffic, 21, [updated("same", 4n, 0n)]);
    consume(traffic, 22, [closed("same", { uplinkTotal: 207n })]);

    expect(windowFor(traffic, 10)).toMatchObject({
      observedTotal: { uplink: 14n, downlink: 0n },
      incomplete: true,
    });
    expect(windowFor(traffic, 21)).toMatchObject({
      samples: [{ observedAt: 21, uplink: 4n }, { observedAt: 22, uplink: 3n }],
      incomplete: false,
    });
  });

  it("marks live NEW totals that absorbed an entire short connection as incomplete", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [], true);
    const totals = { uplinkTotal: 12n, downlinkTotal: 200n };
    consume(traffic, 3, [opened("short", totals), closed("short", totals)]);
    expect(windowFor(traffic, 2)).toMatchObject({
      observedTotal: { uplink: 0n, downlink: 0n },
      samples: [], incomplete: true, historyTruncated: false,
    });
  });

  it("invalidates old metadata and closing baselines on an explicit subscription gap", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 10, [opened("same", { outbound: "old", uplinkTotal: 10n })], true);
    traffic.markGap(20);
    consume(traffic, 30, [updated("same", 7n, 0n), closed("same", { uplinkTotal: 200n })]);
    expect(windowFor(traffic, 10)).toMatchObject({
      observedTotal: { uplink: 7n, downlink: 0n },
      samples: [{ observedAt: 30, uplink: 7n, attribution: null }],
      incomplete: true,
    });
    expect(windowFor(traffic, 40).incomplete).toBe(true);
  });

  it("keeps measured updates when a zero marker makes cumulative closing counters ambiguous", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [opened("live", { uplinkTotal: 40n, downlinkTotal: 70n })], true);
    consume(traffic, 2, [updated("live", 3n, 9n)]);
    consume(traffic, 3, [updated("live", 0n, 0n)]);
    consume(traffic, 4, [updated("live", 7n, 4n)]);
    consume(traffic, 5, [closed("live", { uplinkTotal: 100n, downlinkTotal: 200n })]);

    expect(windowFor(traffic, 1)).toMatchObject({
      observedTotal: { uplink: 10n, downlink: 13n },
      samples: [{ observedAt: 2 }, { observedAt: 4 }],
      incomplete: true,
    });
  });

  it("handles independent unknown counter directions and reports incomplete closing frames", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [opened("partial", { uplinkTotal: -1n, downlinkTotal: 4n }), opened("missing")], true);
    consume(traffic, 2, [updated("partial", 8n, 2n), updated("missing", 4n, -1n)]);
    consume(traffic, 3, [closed("partial", { uplinkTotal: 99n, downlinkTotal: 7n }), closed("missing")]);

    expect(windowFor(traffic, 1)).toMatchObject({
      observedTotal: { uplink: 12n, downlink: 3n },
      samples: [{ uplink: 8n, downlink: 2n }, { uplink: 4n, downlink: 0n }, { uplink: 0n, downlink: 1n }],
      incomplete: true,
    });
  });

  it("attributes only sanitized, bounded and reported native dimensions", () => {
    const traffic = new ConnectionTrafficModel((value) => value.replaceAll("example-secret", "[redacted]"));
    consume(traffic, 1, [opened("live", {
      domain: "example-secret.test",
      source: "not a grouping dimension",
      outbound: "x".repeat(1_024),
      network: "unexpected",
      ipVersion: 0,
    })], true);
    consume(traffic, 2, [updated("live", 1n, 0n)]);

    expect(windowFor(traffic, 1).samples.map(({ attribution }) => attribution)).toEqual([{
      domain: "[redacted].test",
      process: null,
      inbound: null,
      outbound: null,
      rule: null,
      protocol: null,
      network: null,
      ipVersion: null,
      user: null,
    }]);
  });

  it("keeps exact update counts for evicted connections without guessing their groups", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, Array.from({ length: CONNECTION_LIMIT + 1 }, (_, i) => opened(`id-${i}`)), true);
    consume(traffic, 60_000, [updated("id-0", 8n, 7n)]);
    expect(windowFor(traffic, 45_000)).toMatchObject({ samples: [{ attribution: null }], incomplete: true });
    consume(traffic, 60_001, [closed("id-0", { uplinkTotal: 90n, downlinkTotal: 90n })]);
    expect(windowFor(traffic, 1)).toMatchObject({
      observedTotal: { uplink: 8n, downlink: 7n },
      samples: [{ attribution: null }],
      incomplete: true,
    });
  });

  it("redacts a credential before removing meaningful whitespace from the display label", () => {
    const marker = " synthetic\tmarker";
    const traffic = new ConnectionTrafficModel((value) => value.replaceAll(marker, "[redacted]"));
    consume(traffic, 1, [opened("live", { outbound: marker })], true);
    consume(traffic, 2, [updated("live", 5n, 1n)]);
    expect(windowFor(traffic, 1).samples).toMatchObject([{ attribution: { outbound: "[redacted]" } }]);
  });

  it("bounds history by sample count and time while preserving the observed total", () => {
    const traffic = new ConnectionTrafficModel((value) => value);
    consume(traffic, 1, [opened("live")], true);
    consume(traffic, 2, [updated("live", 3n, 0n)]);
    consume(traffic, 3, Array.from({ length: CONNECTION_LIMIT }, () => updated("live", 1n, 0n)));
    expect(windowFor(traffic, 2)).toMatchObject({
      observedTotal: { uplink: BigInt(CONNECTION_LIMIT) + 3n, downlink: 0n },
      historyTruncated: true,
      incomplete: true,
    });
    expect(windowFor(traffic, 2).samples).toHaveLength(CONNECTION_LIMIT);
    expect(windowFor(traffic, 3).historyTruncated).toBe(false);

    consume(traffic, 300_004, [updated("live", 0n, 8n)]);
    expect(windowFor(traffic, 3)).toMatchObject({
      observedTotal: { uplink: BigInt(CONNECTION_LIMIT) + 3n, downlink: 8n },
      samples: [{ observedAt: 300_004, uplink: 0n, downlink: 8n }],
      historyTruncated: true,
      incomplete: true,
    });
    expect(windowFor(traffic, 4).historyTruncated).toBe(false);
  });
});

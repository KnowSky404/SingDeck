import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { ConnectionTrafficModel, type ConnectionTrafficObservation, type TrafficAttribution } from "@/api/connection-traffic";
import { summarizeTraffic, trafficDimensions, trafficReport, trafficShare, type TrafficDimension } from "@/features/traffic/analytics";
import { redactNativeConnectionText } from "@/lib/native-connection-text";
import { ConnectionEventsSchema, ConnectionEventType } from "@/proto/daemon/started_service_pb";

const fields: TrafficAttribution = {
  domain: "example.test", process: "browser", inbound: "mixed", outbound: "direct",
  rule: "local", protocol: "tls", network: "tcp", ipVersion: 6, user: "guest",
};

it("filters time boundaries, groups all nine dimensions, and keeps observed unknown bytes in shares", () => {
  const big = 9_007_199_254_740_993n;
  const observation: ConnectionTrafficObservation = {
    observedTotal: { uplink: big * 10n, downlink: 100n }, observedSince: 2, interrupted: false, discardedThrough: 3,
    samples: [
      { observedAt: 0, uplink: 101n, downlink: 0n, attribution: fields },
      { observedAt: 3, uplink: big, downlink: 0n, attribution: fields },
      { observedAt: 4, uplink: 6n, downlink: big, attribution: fields },
      { observedAt: 5, uplink: 0n, downlink: big, attribution: null },
      { observedAt: 6, uplink: 500n, downlink: 500n, attribution: fields },
    ],
  };
  for (const dimension of Object.keys(trafficDimensions) as TrafficDimension[]) {
    expect(summarizeTraffic(observation, dimension, 3, 5)).toMatchObject({
      dimension, incomplete: true, historyTruncated: true,
      totals: { uplink: big + 6n, downlink: big * 2n },
      ranked: [{ label: String(fields[dimension]), uplink: big + 6n, downlink: big }],
      unattributed: { label: null, uplink: 0n, downlink: big },
    });
  }
  expect(trafficShare(big * 2n + 6n, big * 3n + 6n)).toBe(6667);
  expect(trafficShare(big, big * 3n + 6n)).toBe(3333);
  expect(trafficShare(0n, 0n)).toBe(0);
});

it.each(["=1+1", "+1+1", "-1+1", "@SUM(1)", "\u0000\t =1+1", "\r\n +1+1", "\u200b ＝1+1", "' -1+1"])(
  "prefixes formula-like or control-prefixed CSV text with inert text",
  (label) => {
    const observation: ConnectionTrafficObservation = {
      observedTotal: { uplink: 1n, downlink: 0n }, observedSince: 0, interrupted: false,
      samples: [{ observedAt: 1, uplink: 1n, downlink: 0n, attribution: { ...fields, outbound: label } }],
    };
    const report = trafficReport(summarizeTraffic(observation, "outbound", 0, 2), "csv");
    expect(report).toContain(`,true,"Text: ${label}",1,0,10000`);
    expect(report).not.toContain(`,true,"${label}",`);
  },
);

it("keeps commas, quotes and line boundaries inside a single quoted CSV label", () => {
  const label = 'route",=1+1\nnext;value';
  const observation: ConnectionTrafficObservation = {
    observedTotal: { uplink: 1n, downlink: 0n }, observedSince: 0, interrupted: false,
    samples: [{ observedAt: 1, uplink: 1n, downlink: 0n, attribution: { ...fields, outbound: label } }],
  };
  const report = trafficReport(summarizeTraffic(observation, "outbound", 0, 2), "csv");
  expect(report).toContain(',true,"route"",=1+1\nnext;value",1,0,10000');
});

it("exports only the selected redacted grouping, exact counters and coverage metadata", () => {
  const marker = ["fixture", "private"].join("+");
  const traffic = new ConnectionTrafficModel((value) => redactNativeConnectionText(value, (text) => text.replaceAll(marker, "[redacted]")));
  traffic.consume(create(ConnectionEventsSchema, {
    reset: true,
    events: [{ id: "never-export-id", connection: {
      id: "never-export-id", outbound: encodeURIComponent(marker),
      processInfo: { processPath: "C:\\private-profile\\app.exe" },
      source: "192.0.2.1:5050", destination: "192.0.2.37:443", domain: "https://example.test/path?private=value",
    } }],
  }), 3);
  const big = 9_007_199_254_740_993n;
  traffic.consume(create(ConnectionEventsSchema, {
    events: [{ id: "never-export-id", type: ConnectionEventType.CONNECTION_EVENT_UPDATE, uplinkDelta: big }],
  }), 4);
  const model = traffic.snapshot();
  expect(model.samples[0]?.attribution).toMatchObject({ domain: null, process: "app.exe", outbound: "[redacted]" });
  const summary = summarizeTraffic(model, "outbound", 2, 5);
  const report = trafficReport(summary, "json");
  expect(JSON.parse(report)).toEqual({
    dimension: "outbound", windowStart: new Date(2).toISOString(), windowEnd: new Date(5).toISOString(), timeBasis: "received_at",
    incomplete: true, historyTruncated: false, observedUploadBytes: big.toString(), observedDownloadBytes: "0",
    groups: [{ label: "[redacted]", uploadBytes: big.toString(), downloadBytes: "0", shareBasisPoints: 10_000 }],
  });
  for (const format of ["csv", "json"] as const) {
    const output = trafficReport(summary, format);
    for (const privateValue of [marker, encodeURIComponent(marker), "never-export-id", "private-profile", "app.exe", "192.0.2.", "private=value"]) {
      expect(output).not.toContain(privateValue);
    }
  }
});

it("checks protected labels at each display normalization boundary before export", () => {
  const privateLabel = " private fixture label";
  const styledLabel = " \x1b[1mprivate fixture label\x1b[0m";
  const traffic = new ConnectionTrafficModel((value) => value.replaceAll(privateLabel, "[redacted]"));
  traffic.consume(create(ConnectionEventsSchema, {
    reset: true,
    events: [{ id: "fixture", connection: { id: "fixture", outbound: styledLabel } }],
  }), 1);
  traffic.consume(create(ConnectionEventsSchema, {
    events: [{ id: "fixture", type: ConnectionEventType.CONNECTION_EVENT_UPDATE, uplinkDelta: 10n }],
  }), 2);

  const summary = summarizeTraffic(traffic.snapshot(), "outbound", 1, 2);
  expect(summary.ranked).toMatchObject([{ label: "[redacted]", uplink: 10n }]);
  for (const format of ["csv", "json"] as const) {
    const output = trafficReport(summary, format);
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(privateLabel.trim());
  }
});

it("keeps native labels with meaningful outer spaces in separate groups", () => {
  const labels = ["Office", " Office "];
  const traffic = new ConnectionTrafficModel((value) => value);
  traffic.consume(create(ConnectionEventsSchema, {
    reset: true,
    events: labels.map((outbound, index) => ({ id: `fixture-${index}`, connection: { outbound } })),
  }), 1);
  traffic.consume(create(ConnectionEventsSchema, {
    events: labels.map((_, index) => ({
      id: `fixture-${index}`, type: ConnectionEventType.CONNECTION_EVENT_UPDATE, downlinkDelta: BigInt(index + 1),
    })),
  }), 2);

  const summary = summarizeTraffic(traffic.snapshot(), "outbound", 1, 2);
  expect(summary.ranked.map(({ label }) => label)).toEqual([labels[1], labels[0]]);
  expect(JSON.parse(trafficReport(summary, "json")).groups).toMatchObject([
    { label: labels[1], downloadBytes: "2" }, { label: labels[0], downloadBytes: "1" },
  ]);
  expect(trafficReport(summary, "csv")).toContain('true," Office ",0,2');
});

it("keeps matched-rule groups distinct while masking private match conditions in downloads", () => {
  const rules = ["source_ip_cidr=192.0.2.0/24", "process_path=/private/account/app"];
  const observation: ConnectionTrafficObservation = {
    observedTotal: { uplink: 3n, downlink: 0n }, observedSince: 0, interrupted: false,
    samples: rules.map((rule, index) => ({
      observedAt: 1, uplink: BigInt(index + 1), downlink: 0n, attribution: { ...fields, rule },
    })),
  };
  const summary = summarizeTraffic(observation, "rule", 0, 2);
  expect(summary.ranked.map(({ label }) => label)).toEqual([rules[1], rules[0]]);
  const json = trafficReport(summary, "json");
  const csv = trafficReport(summary, "csv");
  expect(JSON.parse(json).groups).toMatchObject([
    { label: "Rule 1", uploadBytes: "2" }, { label: "Rule 2", uploadBytes: "1" },
  ]);
  expect(csv).toContain('true,"Rule 1",2,0,6667');
  expect(csv).toContain('true,"Rule 2",1,0,3333');
  for (const rule of rules) {
    expect(json).not.toContain(rule);
    expect(csv).not.toContain(rule);
  }
});

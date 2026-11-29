import {
  connectionTrafficWindow,
  type ConnectionTrafficObservation,
  type TrafficAttribution,
} from "@/api/connection-traffic";

export const trafficDimensions = {
  domain: "Domain",
  process: "Process",
  inbound: "Inbound",
  outbound: "Outbound",
  rule: "Matched rule",
  protocol: "Protocol",
  network: "TCP / UDP",
  ipVersion: "IPv4 / IPv6",
  user: "User",
} satisfies Record<keyof TrafficAttribution, string>;

export type TrafficDimension = keyof typeof trafficDimensions;
export type TrafficBytes = { uplink: bigint; downlink: bigint };
export type TrafficGroup = TrafficBytes & { label: string | null };

export function totalBytes({ uplink, downlink }: TrafficBytes) {
  return uplink + downlink;
}

// Round to one hundredth of a percent without converting byte counters to numbers.
export function trafficShare(bytes: bigint, total: bigint) {
  return total === 0n ? 0 : Number((bytes * 10_000n + total / 2n) / total);
}

export function summarizeTraffic(
  observation: ConnectionTrafficObservation,
  dimension: TrafficDimension,
  since: number,
  until: number,
) {
  const { samples, incomplete, historyTruncated } = connectionTrafficWindow(observation, since);
  const totals = { uplink: 0n, downlink: 0n };
  const groups = new Map<string | null, TrafficGroup>();
  for (const sample of samples) {
    if (sample.observedAt > until) continue;
    const label = sample.attribution?.[dimension]?.toString() || null;
    const group = groups.get(label) ?? { label, uplink: 0n, downlink: 0n };
    group.uplink += sample.uplink;
    group.downlink += sample.downlink;
    groups.set(label, group);
    totals.uplink += sample.uplink;
    totals.downlink += sample.downlink;
  }
  const unattributed = groups.get(null);
  groups.delete(null);
  const ranked = [...groups.values()].sort((a, b) => {
    const difference = totalBytes(b) - totalBytes(a);
    return difference === 0n ? (a.label ?? "").localeCompare(b.label ?? "") : difference > 0n ? 1 : -1;
  });
  return { dimension, since, until, incomplete, historyTruncated, totals, ranked, unattributed };
}

function csvText(value: string) {
  // Spreadsheet apps can ignore leading blanks or format controls and fold full-width operators.
  const significant = value.normalize("NFKC").replace(/^['\p{White_Space}\p{Cc}\p{Cf}]+/u, "");
  const safe = /^[=+@−-]/u.test(significant) || /^[\p{Cc}\p{Cf}]/u.test(value)
    ? `Text: ${value}`
    : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function trafficReport(summary: ReturnType<typeof summarizeTraffic>, format: "csv" | "json") {
  const start = new Date(summary.since).toISOString();
  const end = new Date(summary.until).toISOString();
  const total = totalBytes(summary.totals);
  const groups = summary.unattributed ? [...summary.ranked, summary.unattributed] : summary.ranked;
  const rows = groups.map((group, index) => ({
    // The native rule description can embed source CIDRs and full process paths.
    label: summary.dimension === "rule" && group.label !== null ? `Rule ${index + 1}` : group.label,
    uploadBytes: group.uplink.toString(),
    downloadBytes: group.downlink.toString(),
    shareBasisPoints: trafficShare(totalBytes(group), total),
  }));
  if (format === "json") {
    return JSON.stringify({
      dimension: summary.dimension,
      windowStart: start,
      windowEnd: end,
      timeBasis: "received_at",
      incomplete: summary.incomplete,
      historyTruncated: summary.historyTruncated,
      observedUploadBytes: summary.totals.uplink.toString(),
      observedDownloadBytes: summary.totals.downlink.toString(),
      groups: rows,
    }, null, 2);
  }
  return [
    "dimension,window_start,window_end,time_basis,incomplete,history_truncated,attributed,label,upload_bytes,download_bytes,share_basis_points",
    ...rows.map(({ label, uploadBytes, downloadBytes, shareBasisPoints }) => [
      summary.dimension, start, end, "received_at", summary.incomplete, summary.historyTruncated, label !== null,
      csvText(label ?? ""), uploadBytes, downloadBytes, shareBasisPoints,
    ].join(",")),
  ].join("\r\n");
}

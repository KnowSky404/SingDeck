import stripAnsi from "strip-ansi";
import {
  ConnectionEventType,
  type Connection,
  type ConnectionEvents,
} from "@/proto/daemon/started_service_pb";
import { CONNECTION_LIMIT } from "./state";

const HISTORY_MS = 5 * 60 * 1000;
const FIELD_LIMIT = 256;
const labelTransforms = [
  stripAnsi,
  (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, ""),
];

export interface TrafficAttribution {
  readonly domain: string | null;
  readonly process: string | null;
  readonly inbound: string | null;
  readonly outbound: string | null;
  readonly rule: string | null;
  readonly protocol: string | null;
  readonly network: "tcp" | "udp" | null;
  readonly ipVersion: 4 | 6 | null;
  readonly user: string | null;
}

export interface ConnectionTrafficSample {
  readonly observedAt: number;
  readonly uplink: bigint;
  readonly downlink: bigint;
  readonly attribution: TrafficAttribution | null;
}

export interface ConnectionTrafficObservation {
  readonly observedTotal: { readonly uplink: bigint; readonly downlink: bigint };
  readonly samples: readonly ConnectionTrafficSample[];
  readonly observedSince?: number;
  readonly lastGapAt?: number;
  readonly discardedThrough?: number;
  readonly interrupted: boolean;
}

export function connectionTrafficWindow(observation: ConnectionTrafficObservation, since: number) {
  const { observedTotal, samples, observedSince, lastGapAt, discardedThrough, interrupted } = observation;
  const historyTruncated = discardedThrough !== undefined && discardedThrough >= since;
  return {
    observedTotal,
    samples: samples.filter(({ observedAt }) => observedAt >= since),
    historyTruncated,
    incomplete: interrupted || observedSince === undefined || observedSince > since ||
      (lastGapAt !== undefined && lastGapAt >= since) || historyTruncated,
  };
}

interface ConnectionBaseline {
  attribution: TrafficAttribution;
  uplink: bigint | null;
  downlink: bigint | null;
}

function counter(value: bigint): bigint | null {
  return value >= 0n ? value : null;
}

function remainder(final: bigint | undefined, baseline: bigint | null): bigint | null {
  return final === undefined || baseline === null || final < baseline ? null : final - baseline;
}

export class ConnectionTrafficModel {
  private readonly active = new Map<string, ConnectionBaseline>();
  private readonly settled = new Set<string>();
  private samples: ConnectionTrafficSample[] = [];
  private uplink = 0n;
  private downlink = 0n;
  private observedAt = 0;
  private observedSince?: number;
  private lastGapAt?: number;
  private discardedThrough?: number;
  private interrupted = false;
  private observation?: ConnectionTrafficObservation;

  constructor(private readonly redact: (value: string) => string) {}

  consume(batch: ConnectionEvents, receivedAt: number) {
    this.observedAt = Math.max(this.observedAt, receivedAt);
    this.observation = undefined;
    if (batch.reset) {
      if (this.observedSince !== undefined) this.lastGapAt = this.observedAt;
      this.active.clear();
      this.settled.clear();
      this.interrupted = false;
    }
    this.observedSince ??= this.observedAt;

    for (const event of batch.events) {
      const { id, connection, type } = event;
      if (!id || id.length > FIELD_LIMIT || (connection?.id && connection.id !== id)) {
        this.lastGapAt = this.observedAt;
        continue;
      }
      if (type === ConnectionEventType.CONNECTION_EVENT_NEW) {
        if (!connection) this.lastGapAt = this.observedAt;
        else if (!this.active.has(id) && !this.settled.has(id)) {
          // A live NEW can already include some of a short-lived connection's bytes.
          if (!batch.reset && (connection.uplinkTotal !== 0n || connection.downlinkTotal !== 0n))
            this.lastGapAt = this.observedAt;
          if (connection.closedAt === 0n) this.remember(id, connection);
          else this.rememberClosed(id);
        }
        continue;
      }
      if (batch.reset) {
        this.lastGapAt = this.observedAt;
        continue;
      }

      const previous = this.active.get(id);
      if (type === ConnectionEventType.CONNECTION_EVENT_UPDATE) {
        const up = counter(event.uplinkDelta);
        const down = counter(event.downlinkDelta);
        if (previous) {
          // An all-zero UPDATE also represents a counter reset in API 4.
          if (up === 0n && down === 0n) {
            previous.uplink = null;
            previous.downlink = null;
          } else {
            previous.uplink = previous.uplink === null || up === null ? null : previous.uplink + up;
            previous.downlink = previous.downlink === null || down === null ? null : previous.downlink + down;
          }
        } else this.lastGapAt = this.observedAt;
        this.record(up, down, previous?.attribution ?? null);
      } else if (type === ConnectionEventType.CONNECTION_EVENT_CLOSED) {
        if (this.settled.has(id)) continue;
        this.active.delete(id);
        this.rememberClosed(id);
        this.record(
          remainder(connection?.uplinkTotal, previous?.uplink ?? null),
          remainder(connection?.downlinkTotal, previous?.downlink ?? null),
          previous?.attribution ?? null,
        );
      } else {
        this.lastGapAt = this.observedAt;
      }
    }
    this.trim();
  }

  markGap(receivedAt: number) {
    this.observedAt = Math.max(this.observedAt, receivedAt);
    this.lastGapAt = this.observedAt;
    this.active.clear();
    this.settled.clear();
    this.interrupted = true;
    this.observation = undefined;
    this.trim();
  }

  snapshot(): ConnectionTrafficObservation {
    return this.observation ??= {
      observedTotal: { uplink: this.uplink, downlink: this.downlink },
      samples: this.samples.slice(),
      observedSince: this.observedSince,
      lastGapAt: this.lastGapAt,
      discardedThrough: this.discardedThrough,
      interrupted: this.interrupted,
    };
  }

  private rememberClosed(id: string) {
    if (this.settled.size >= CONNECTION_LIMIT)
      this.settled.delete(this.settled.values().next().value!);
    this.settled.add(id);
  }

  private remember(id: string, connection: Connection) {
    if (this.active.size >= CONNECTION_LIMIT) {
      this.active.delete(this.active.keys().next().value!);
      this.lastGapAt = this.observedAt;
    }
    const field = (value: string): string | null => {
      if (!value || value.length > FIELD_LIMIT) return null;
      let safe = this.redact(value);
      // Check each projection while significant whitespace is still present.
      for (const transform of labelTransforms) {
        const projected = transform(safe);
        if (projected !== safe) safe = this.redact(projected);
      }
      const trimmed = safe.trim();
      if (!trimmed) return null;
      // Also check the text a consumer sees if it trims a label.
      const checked = trimmed === safe ? safe : this.redact(trimmed);
      const label = checked === trimmed ? safe : checked;
      return label && label.length <= FIELD_LIMIT ? label : null;
    };
    const process = connection.processInfo;
    const processPath = field(process?.processPath ?? "");
    const processName = field(processPath?.split(/[\\/]/u).at(-1) ?? "") ||
      field(process?.packageNames[0] ?? "") || (process && process.processId > 0 ? field(`PID ${process.processId}`) : null);
    const domain = field(connection.domain);
    this.active.set(id, {
      uplink: counter(connection.uplinkTotal),
      downlink: counter(connection.downlinkTotal),
      attribution: {
        domain: domain && !/[/@?#]/u.test(domain) ? domain : null,
        process: processName,
        inbound: field(connection.inbound),
        outbound: field(connection.outbound),
        rule: field(connection.rule),
        protocol: field(connection.protocol),
        network: connection.network === "tcp" || connection.network === "udp" ? connection.network : null,
        ipVersion: connection.ipVersion === 4 || connection.ipVersion === 6 ? connection.ipVersion : null,
        user: field(connection.user),
      },
    });
  }

  private record(uplink: bigint | null, downlink: bigint | null, attribution: TrafficAttribution | null) {
    if (uplink === null || downlink === null) this.lastGapAt = this.observedAt;
    const up = uplink ?? 0n;
    const down = downlink ?? 0n;
    if (up === 0n && down === 0n) return;
    this.uplink += up;
    this.downlink += down;
    this.samples.push({ observedAt: this.observedAt, uplink: up, downlink: down, attribution });
  }

  private trim() {
    let removed = Math.max(0, this.samples.length - CONNECTION_LIMIT);
    while (removed < this.samples.length &&
      this.samples[removed].observedAt < this.observedAt - HISTORY_MS) removed++;
    if (removed > 0) {
      this.discardedThrough = this.samples[removed - 1].observedAt;
      this.samples = this.samples.slice(removed);
    }
  }
}

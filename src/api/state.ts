import { initialCapabilities, type Capabilities } from "./capabilities";
import { parseAnsi, plainLog } from "@/lib/ansi";
import type { NotificationEntry } from "./notifications";
import { create } from "@bufbuild/protobuf";
import {
  ConnectionSchema,
  ConnectionEventType,
  type Connection,
  type ConnectionEvent,
  type ConnectionEvents,
  type Log,
  type LogLevel,
  type Version,
  type Status,
  type ServiceStatus,
  type Group,
  type GroupItem,
  type DeprecatedWarning,
} from "@/proto/daemon/started_service_pb";
import type { RuntimeObservation } from "./runtime";
import { isVpnProtocol, type VpnProtocol, type VpnStatus } from "./vpn-status";
import type { TaildropActionState, TaildropInboxView } from "./taildrop";
import type { USBIPServerSummary } from "./usbip-status";
import type { TailscaleEndpoint } from "./tailscale";
import type { ConnectionTrafficObservation } from "./connection-traffic";

export const LOG_LIMIT = 2000;
export const CONNECTION_LIMIT = 10000;
export interface LogEntry {
  id: number;
  receivedAt: number;
  level: LogLevel;
  message: string;
  text: string;
}
type NativeStatusChannel = "usbip" | "tailscale" | "taildrop" | VpnProtocol;
export type DetailChannel = "connections" | "outbounds" | "clashMode" | "notifications" | NativeStatusChannel;
export type Channel = "service" | "status" | "groups" | "logs" | DetailChannel;

export function isNativeStatusChannel(channel: Channel): channel is NativeStatusChannel {
  return channel === "usbip" || channel === "tailscale" || channel === "taildrop" || isVpnProtocol(channel);
}

export interface Snapshot {
  phase: "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
  error?: string;
  authenticationFailed?: boolean;
  version?: Version;
  service?: ServiceStatus;
  serviceActionsReady: boolean;
  topologyGeneration: number;
  detailChannel: DetailChannel;
  status?: Status;
  startedAt?: bigint;
  defaultLogLevel?: LogLevel;
  groups?: Group[];
  outbounds?: GroupItem[];
  clashModeOptions?: string[];
  currentClashMode?: string;
  changingClashMode?: boolean;
  usbipServers?: USBIPServerSummary[];
  tailscaleEndpoints?: TailscaleEndpoint[];
  taildropInbox?: TaildropInboxView;
  taildropAction?: TaildropActionState;
  vpnStatus?: VpnStatus;
  capabilities: Capabilities;
  warnings?: DeprecatedWarning[];
  checkingWarnings?: boolean;
  testingLatencies?: boolean;
  latencyTestSource?: "groups" | "outbounds";
  stoppingLatencyTests?: boolean;
  testingManualLatencies?: ReadonlySet<string>;
  latencyTestError?: string;
  latencyTestSent?: boolean;
  logs: LogEntry[];
  notifications: NotificationEntry[];
  connections: ReadonlyMap<string, Connection>;
  connectionOutboundOrdinals: ReadonlyMap<string, number>;
  connectionGeneration: number;
  connectionOverflow: boolean;
  connectionTraffic: ConnectionTrafficObservation;
  runtime: RuntimeObservation;
  streamErrors: Partial<Record<Channel, string>>;
  loaded: Partial<Record<Channel, boolean>>;
}
export const initialSnapshot = (): Snapshot => ({
  phase: "disconnected",
  serviceActionsReady: false,
  topologyGeneration: 0,
  detailChannel: "connections",
  capabilities: initialCapabilities(),
  logs: [],
  notifications: [],
  connections: new Map(),
  connectionOutboundOrdinals: new Map(),
  connectionGeneration: 0,
  connectionOverflow: false,
  connectionTraffic: { observedTotal: { uplink: 0n, downlink: 0n }, samples: [], interrupted: false },
  runtime: { samples: [], events: [], lastFrameAt: {} },
  streamErrors: {},
  loaded: {},
});

export function hasCurrentConnections(snapshot: Snapshot) {
  return snapshot.phase === "connected" &&
    snapshot.loaded.connections === true &&
    !snapshot.streamErrors.connections;
}

export function hasCurrentLogs(snapshot: Snapshot) {
  return snapshot.phase === "connected" &&
    snapshot.loaded.logs === true &&
    !snapshot.authenticationFailed &&
    !snapshot.streamErrors.logs;
}

function couldRenderSecret(message: string, secret: string) {
  // Rendering can remove characters and collapse whitespace. Skip styling work for unrelated text.
  let start = 0;
  for (let index = 0; index < secret.length; index++) {
    const character = secret[index];
    if (character === " ") continue;
    const found = message.indexOf(character, start);
    if (found < 0) return false;
    start = found + 1;
  }
  return true;
}

function projectLogText(raw: string, secret: string): Pick<LogEntry, "message" | "text"> {
  let safe = raw;
  if (secret) {
    const plain = plainLog(raw);
    safe = (plain.includes(secret) ? plain : raw).replaceAll(secret, "[redacted]");
  }
  const message = safe.slice(0, 16384);
  const text = plainLog(message);
  if (secret && couldRenderSecret(message, secret)) {
    const rendered = parseAnsi(message).map((part) => part.text).join("");
    // Overview collapses whitespace, while Logs retains the original spacing.
    const compact = rendered.replace(/[\t\n\f\r ]+/g, " ").replace(/^ | $/g, "");
    if (text.includes(secret) || rendered.includes(secret) || compact.includes(secret)) {
      return { message: "[redacted]", text: "[redacted]" };
    }
  }
  return { message, text };
}

export function appendLogs(
  current: LogEntry[],
  batch: Log,
  sequence: { value: number },
  now: number,
  secret = "",
): LogEntry[] {
  const base = batch.reset ? [] : current;
  return [
    ...base,
    ...batch.messages.slice(-LOG_LIMIT).map((m) => ({
      id: ++sequence.value,
      receivedAt: now,
      level: m.level,
      ...projectLogText(m.message, secret),
    })),
  ].slice(-LOG_LIMIT);
}

export function applyConnections(
  current: ReadonlyMap<string, Connection>,
  batch: ConnectionEvents,
): Map<string, Connection> {
  const draft = batch.reset ? new Map<string, Connection>() : new Map(current);
  return applyConnectionEvents(draft, batch.events);
}

export function applyConnectionEvents(
  draft: Map<string, Connection>,
  events: readonly ConnectionEvent[],
): Map<string, Connection> {
  for (const e of events) {
    if (
      e.type === ConnectionEventType.CONNECTION_EVENT_CLOSED ||
      (e.connection && e.connection.closedAt > 0n)
    ) {
      const row = e.connection ?? draft.get(e.id);
      const closedAt = e.closedAt || row?.closedAt;
      if (row && closedAt && closedAt > 0n)
        draft.set(
          e.id,
          create(ConnectionSchema, {
            ...row,
            closedAt,
            uplink: 0n,
            downlink: 0n,
          }),
        );
      else draft.delete(e.id);
    } else if (
      e.type === ConnectionEventType.CONNECTION_EVENT_NEW &&
      e.connection
    )
      draft.set(e.id, e.connection);
    else if (e.type === ConnectionEventType.CONNECTION_EVENT_UPDATE) {
      const row = draft.get(e.id);
      if (row && row.closedAt === 0n)
        draft.set(
          e.id,
          create(ConnectionSchema, {
            ...row,
            uplink: e.uplinkDelta,
            downlink: e.downlinkDelta,
            uplinkTotal: row.uplinkTotal + e.uplinkDelta,
            downlinkTotal: row.downlinkTotal + e.downlinkDelta,
          }),
        );
    }
  }
  return draft;
}

export function assertCompatible(version: Version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.version);
  if (
    version.apiVersion !== 4 ||
    !match ||
    Number(match[1]) < 1 ||
    (Number(match[1]) === 1 && Number(match[2]) < 14)
  ) {
    throw new CompatibilityError(
      "Unsupported API. SingDeck currently requires stable sing-box ≥1.14.0 with Service API 4.",
    );
  }
}
export class CompatibilityError extends Error {}

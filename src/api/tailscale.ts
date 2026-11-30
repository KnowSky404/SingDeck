import type { TailscaleEndpointStatus, TailscalePeer } from "@/proto/daemon/started_service_pb";
import { safeNativeText } from "./notifications";

export const TAILSCALE_ENDPOINT_LIMIT = 64;
export const TAILSCALE_PEER_LIMIT = 128;
const TAILSCALE_GROUP_LIMIT = 32;
const privateFieldLimit = 8192;
const privatePartLimit = 2048;
const privateFieldLength = 2048;
const shortName = /^[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

// Backend states recognized by sing-box v1.14.0 in experimental/locale/locale.go.
export const tailscaleStateLabels = {
  NoState: "Initializing",
  InUseOtherUser: "In use by another user",
  NeedsLogin: "Login required",
  NeedsMachineAuth: "Device approval required",
  Stopped: "Stopped",
  Starting: "Starting",
  Running: "Running",
  Unknown: "Unknown",
} as const;

type BackendState = keyof typeof tailscaleStateLabels;
type EndpointObservation = Pick<TailscaleEndpointStatus, "endpointTag" | "backendState"> &
  Partial<Pick<TailscaleEndpointStatus, "self" | "userGroups" | "exitNode" | "stateText" | "authURL" |
    "networkName" | "magicDNSSuffix" | "certDomains" | "canShareFiles" | "unreadFileCount">>;

export type TailscalePeerView = Readonly<{ number: number; name?: string; online: boolean }>;
export type TailscaleTopology = Readonly<{
  self?: Omit<TailscalePeerView, "number">;
  groups: ReadonlyArray<Readonly<{ number: number; peers: readonly TailscalePeerView[] }>>;
  exit?: Readonly<{ name?: string }>;
  limited: boolean;
}>;
export type TailscaleEndpoint = Readonly<{
  tag: string;
  state: BackendState;
  topology?: TailscaleTopology;
  topologyLimited?: true;
  unreadFileCount?: number;
  taildropReadTarget?: number;
}>;

function* peerPrivateFields(peer?: TailscalePeer) {
  if (!peer) return;
  yield peer.stableID;
  yield peer.os;
  // Only exempt the DNS label that agrees with the separate hostname field.
  const suffix = peer.dnsName.indexOf(".");
  const dnsHost = suffix < 0 ? peer.dnsName : peer.dnsName.slice(0, suffix);
  if (peer.dnsName.length > privateFieldLength || dnsHost.toLowerCase() !== peer.hostName.toLowerCase()) {
    yield peer.dnsName;
  } else if (suffix >= 0) {
    yield peer.dnsName.slice(suffix + 1);
  }
  yield* peer.tailscaleIPs;
  yield* peer.sshHostKeys;
}

function* topologyPrivateFields(endpoints: readonly EndpointObservation[]) {
  for (const endpoint of endpoints) {
    if (!Object.hasOwn(tailscaleStateLabels, endpoint.backendState)) yield endpoint.backendState;
    yield endpoint.stateText ?? "";
    yield endpoint.authURL ?? "";
    yield endpoint.networkName ?? "";
    yield endpoint.magicDNSSuffix ?? "";
    yield* endpoint.certDomains ?? [];
    yield* peerPrivateFields(endpoint.self);
    yield* peerPrivateFields(endpoint.exitNode);
    for (const group of endpoint.userGroups ?? []) {
      yield group.userID === 0n ? "" : group.userID.toString();
      yield group.loginName;
      yield group.displayName;
      yield group.profilePicURL;
      for (const peer of group.peers) yield* peerPrivateFields(peer);
    }
  }
}

function* privateLabelParts(value: string) {
  for (let depth = 0; depth <= 2; depth++) {
    const normalized = value.normalize("NFKC").toLowerCase();
    // Match a hostname-compatible address alias as a unit rather than treating each octet as private.
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(normalized) || /^[\da-f]{0,4}:(?:[\da-f]{0,4}:)+[\da-f]{0,4}$/u.test(normalized)) {
      yield normalized.replace(/[.:]+/gu, "-");
      return;
    }
    yield* normalized.match(/[a-z0-9-]+/gu) ?? [];
    if (!normalized.includes("%")) return;
    const decoded = new URLSearchParams(`value=${normalized.replaceAll("+", "%2B").replaceAll("&", "%26")}`).get("value");
    if (decoded === null || decoded === normalized) return;
    value = decoded;
  }
}

/** Retains private label components observed on the current connection, including omitted rows. */
export class TailscaleTopologyPrivacy {
  private readonly parts = new Set<string>();
  private limited = false;

  clear() {
    this.parts.clear();
    this.limited = false;
  }

  retain(endpoints: readonly EndpointObservation[]) {
    if (this.limited) return false;
    let scanned = 0;
    for (const field of topologyPrivateFields(endpoints)) {
      if (++scanned > privateFieldLimit || field.length > privateFieldLength) {
        this.limited = true;
        return false;
      }
      for (const part of privateLabelParts(field)) {
        if (part.length > 63 || this.parts.has(part)) continue;
        if (this.parts.size === privatePartLimit) {
          this.limited = true;
          return false;
        }
        this.parts.add(part);
      }
    }
    return true;
  }

  allows(name: string) {
    const normalized = name.toLowerCase();
    const words = normalized.split("-");
    for (const part of this.parts) {
      if (part.length >= 3 ? normalized.includes(part) : words.includes(part)) return false;
    }
    return true;
  }
}

function displayKey(tag: string) {
  return tag.normalize("NFC").replace(/\s+/gu, " ");
}

export function tailscaleEndpoints(
  endpoints: readonly EndpointObservation[],
  redact: (value: string) => string,
  registerReadTarget?: (tag: string, unread: number) => number,
  privacy = new TailscaleTopologyPrivacy(),
): TailscaleEndpoint[] {
  const redactLabel = (value: string) => /tskey-[\w-]+/iu.test(value) ? "[redacted]" : redact(value);
  const canProject = privacy.retain(endpoints);
  const cleanName = (name: string) => shortName.test(name) && safeNativeText(name, redactLabel, 63) === name &&
    privacy.allows(name) ? name : undefined;
  const remaining = { peers: TAILSCALE_PEER_LIMIT, groups: TAILSCALE_GROUP_LIMIT };
  const bounded = endpoints.slice(0, TAILSCALE_ENDPOINT_LIMIT);
  const rows = bounded.map<TailscaleEndpoint>((endpoint) => {
    const { endpointTag, backendState } = endpoint;
    const state = Object.hasOwn(tailscaleStateLabels, backendState) ? backendState as BackendState : "Unknown";
    const tag = safeNativeText(endpointTag, redactLabel, 160);
    if (state !== "Running") return { tag, state };
    if (!canProject) return { tag, state, topologyLimited: true };
    const topology = projectTopology(endpoint, remaining, cleanName);
    return { tag, state, ...(topology && { topology }) };
  });
  // A truncated inventory cannot rule out a second row for the same endpoint.
  if (endpoints.length > TAILSCALE_ENDPOINT_LIMIT) return rows;
  const labels = new Map<string, number>();
  for (const { tag } of rows) {
    const key = displayKey(tag);
    labels.set(key, (labels.get(key) ?? 0) + 1);
  }
  return rows.map((row, index) => {
    const { endpointTag, canShareFiles, unreadFileCount } = bounded[index];
    if (
      row.state !== "Running" || canShareFiles !== true || unreadFileCount === undefined ||
      !Number.isInteger(unreadFileCount) || unreadFileCount < 0 || unreadFileCount > 0x7fffffff ||
      !row.tag || row.tag === "[redacted]" || row.tag !== endpointTag ||
      /[\p{Cc}\p{Cf}]/u.test(endpointTag) || labels.get(displayKey(row.tag)) !== 1
    ) return row;
    const id = registerReadTarget?.(endpointTag, unreadFileCount);
    return { ...row, unreadFileCount, ...(unreadFileCount > 0 && id !== undefined && { taildropReadTarget: id }) };
  });
}

function projectTopology(
  endpoint: EndpointObservation,
  remaining: { peers: number; groups: number },
  cleanName: (value: string) => string | undefined,
): TailscaleTopology | undefined {
  const { self, userGroups = [], exitNode } = endpoint;
  if (!self && !exitNode && !userGroups.some((group) => group.peers.length)) return undefined;

  const labels = new Set<string>();
  const duplicateLabels = new Set<string>();
  let exitMatches = 0;
  const countLabel = (name: string) => {
    if (!shortName.test(name)) return;
    const key = name.toLowerCase();
    if (labels.has(key)) duplicateLabels.add(key);
    labels.add(key);
  };
  if (self) countLabel(self.hostName);
  for (const group of userGroups) {
    for (const peer of group.peers) {
      countLabel(peer.hostName);
      if (exitNode?.stableID && peer.stableID === exitNode.stableID) exitMatches++;
    }
  }
  const nameFor = (peer: TailscalePeer) => {
    const name = cleanName(peer.hostName);
    return name && !duplicateLabels.has(name.toLowerCase()) ? name : undefined;
  };
  const groups: { number: number; peers: TailscalePeerView[] }[] = [];
  let exitName: string | undefined;
  let count = 0;
  let limited = false;
  for (const group of userGroups) {
    if (!group.peers.length) continue;
    if (!remaining.peers || !remaining.groups) {
      limited = true;
      break;
    }
    const peers = group.peers.slice(0, remaining.peers).map((peer) => {
      const name = nameFor(peer);
      if (exitMatches === 1 && peer.stableID === exitNode?.stableID) exitName = name;
      return { number: ++count, ...(name && { name }), online: peer.online };
    });
    groups.push({ number: groups.length + 1, peers });
    remaining.peers -= peers.length;
    remaining.groups--;
    if (peers.length < group.peers.length) limited = true;
  }
  const selfName = self && nameFor(self);
  return {
    ...(self && { self: { ...(selfName && { name: selfName }), online: self.online } }),
    groups,
    ...(exitNode && { exit: { ...(exitName && { name: exitName }) } }),
    limited,
  };
}

import type { TailscaleEndpointStatus, TailscalePeer } from "@/proto/daemon/started_service_pb";
import { plainLog } from "@/lib/ansi";
import { safeNativeText } from "./notifications";

export const TAILSCALE_ENDPOINT_LIMIT = 64;
export const TAILSCALE_PEER_LIMIT = 128;
const TAILSCALE_GROUP_LIMIT = 32;
const privateFieldLimit = 32_768;
const privatePartLimit = 8192;
const privateFieldLength = 2048;
const privatePartsLengthLimit = 512 * 1024;
const endpointTagScanLimit = 512;
const shortName = /^[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const ipv4Alias = /(?:^|[^a-z0-9])(?:\d{1,3}[.-]){3}\d{1,3}(?=$|[^a-z0-9])/u;
const expandedIpv6Alias = /(?:^|[^a-z0-9])(?:[a-f0-9]{1,4}[-:]){7}[a-f0-9]{1,4}(?=$|[^a-z0-9])/u;
const compressedIpv6Alias = /(?:^|[^a-z0-9])[a-f0-9]{0,4}(?:[:-][a-f0-9]{1,4}){0,6}(?:::|--)(?:[a-f0-9]{1,4}[:-]){0,6}[a-f0-9]{0,4}(?=$|[^a-z0-9])/u;
const ipv6Hextet = /^[a-f0-9]{1,4}$/u;
const decimalOctet = /^\d{1,3}$/u;
const nonAscii = /\P{ASCII}/u;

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
  yield { stableID: peer.stableID };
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

function parseURL(value: string) {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function* privateAuthURLFields(value: string) {
  if (!value) return;
  const url = value.length <= privateFieldLength ? parseURL(value) : undefined;
  const publicLogin = url?.protocol === "https:" && url.hostname === "login.tailscale.com"
    ? /^https:\/\/(?:([^/?#\\]*)@)?login\.tailscale\.com(?::443)?([/?#\\][\s\S]*)?$/iu.exec(value.trim())
    : null;
  if (!publicLogin) {
    yield value;
    return;
  }
  // Preserve raw private URL text, including path segments removed by URL normalization.
  yield publicLogin[1] ?? "";
  yield publicLogin[2] ?? "";
}

function* topologyPrivateFields(endpoints: readonly EndpointObservation[]) {
  for (const endpoint of endpoints) {
    if (!Object.hasOwn(tailscaleStateLabels, endpoint.backendState)) yield endpoint.backendState;
    yield endpoint.stateText ?? "";
    yield* privateAuthURLFields(endpoint.authURL ?? "");
    yield endpoint.networkName ?? "";
    yield endpoint.magicDNSSuffix ?? "";
    yield* endpoint.certDomains ?? [];
    yield* peerPrivateFields(endpoint.self);
    yield* peerPrivateFields(endpoint.exitNode);
    for (const group of endpoint.userGroups ?? []) {
      // Short decimal group IDs often overlap ordinary endpoint numbers.
      const userID = group.userID.toString();
      if (userID.length >= 4) yield userID;
      yield group.loginName;
      yield group.displayName;
      yield group.profilePicURL;
      for (const peer of group.peers) yield* peerPrivateFields(peer);
    }
  }
}

function visibleLabel(value: string) {
  return value.replace(/\p{Default_Ignorable_Code_Point}/gu, "");
}

function normalizedLabel(value: string) {
  return visibleLabel(value).normalize("NFKC");
}

function* privateLabelParts(value: string): Generator<string | { family: 4 | 6; address: string } | { exact: string }> {
  for (let depth = 0; depth <= 2; depth++) {
    const normalized = normalizedLabel(value).toLowerCase();
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(normalized)) {
      const octets = normalized.split(".").map(Number);
      if (octets.every((octet) => octet <= 255)) yield { family: 4, address: octets.join(".") };
      else yield normalized.replaceAll(".", "-");
      return;
    }
    const ipv6 = normalized.includes(":") && /^[\da-f.:]{2,45}$/u.test(normalized)
      ? parseURL(`http://[${normalized}]/`)?.hostname : undefined;
    if (ipv6) {
      const observedAlias = normalized.replace(/^[.:]+|[.:]+$/gu, "").replace(/[.:]+/gu, "-");
      if (observedAlias) yield observedAlias;
      // A hostname alias may collapse any zero run. Retain the canonical nonzero hextets as one value.
      const hextets = ipv6.slice(1, -1).split(":").filter((part) => part && part !== "0");
      if (hextets.length) yield { family: 6, address: hextets.join("-") };
      return;
    }
    yield* normalized.match(/[a-z0-9-]+/gu) ?? [];
    if (nonAscii.test(normalized)) {
      for (const part of normalized.match(/[\p{L}\p{M}\p{N}-]+|\p{S}+/gu) ?? []) {
        if (nonAscii.test(part)) yield part;
      }
    }
    const exact = normalized.trim();
    if (exact && !/[\p{L}\p{M}\p{N}-]/u.test(exact)) yield { exact };
    if (!normalized.includes("%")) return;
    const decoded = new URLSearchParams(`value=${normalized.replaceAll("+", "%2B").replaceAll("&", "%26")}`).get("value");
    if (decoded === null || decoded === normalized) return;
    value = decoded;
  }
}

function octetValue(word: string) {
  if (!decimalOctet.test(word)) return undefined;
  const value = Number(word);
  return value <= 255 ? value : undefined;
}

function hasIpv4Alias(label: string, knownAddresses: ReadonlySet<string>) {
  if (!knownAddresses.size) return false;
  // Only dots and hyphens can separate octets. Spaces and other punctuation break the candidate.
  for (const run of label.split(/[^a-z0-9.-]+/u)) {
    const words = run.split(/[.-]/u);
    for (let index = 0; index + 3 < words.length; index++) {
      const b = octetValue(words[index + 1]);
      const c = octetValue(words[index + 2]);
      if (b === undefined || c === undefined) continue;
      const first = words[index];
      const last = words[index + 3];
      for (let width = 1; width <= Math.min(first.length, 3); width++) {
        const a = octetValue(first.slice(-width));
        if (a === undefined) break;
        for (let length = 1; length <= Math.min(last.length, 3); length++) {
          const d = octetValue(last.slice(0, length));
          if (d === undefined) break;
          if (knownAddresses.has(`${a}.${b}.${c}.${d}`)) return true;
        }
      }
    }
  }
  return false;
}

function appendIpv6Hextet(address: string, hextet: string) {
  const nonzero = hextet.replace(/^0+/u, "");
  if (!nonzero) return address;
  return address ? `${address}-${nonzero}` : nonzero;
}

function hasIpv6Alias(words: readonly string[], knownAddresses: ReadonlySet<string>) {
  if (!knownAddresses.size) return false;
  for (let start = 0; start < words.length; start++) {
    const first = words[start];
    const end = Math.min(start + 8, words.length);
    // Only the edges of an alias can be attached to other label text.
    for (let length = 1; length <= Math.min(first.length, 4); length++) {
      const suffix = first.slice(-length);
      if (!ipv6Hextet.test(suffix)) break;
      let address = appendIpv6Hextet("", suffix);
      if (length === first.length && knownAddresses.has(address)) return true;
      for (let index = start + 1; index < end; index++) {
        const word = words[index];
        for (let width = 1; width <= Math.min(word.length, 4); width++) {
          const prefix = word.slice(0, width);
          if (!ipv6Hextet.test(prefix)) break;
          if (knownAddresses.has(appendIpv6Hextet(address, prefix))) return true;
        }
        if (!ipv6Hextet.test(word)) break;
        address = appendIpv6Hextet(address, word);
      }
    }
  }
  return false;
}

/** Retains private label components observed on the current connection, including omitted rows. */
export class TailscaleTopologyPrivacy {
  private readonly parts = new Map<string, boolean>();
  private readonly exactLabels = new Set<string>();
  private readonly ipv4Addresses = new Set<string>();
  private readonly ipv6Addresses = new Set<string>();
  private partsLength = 0;
  private limited = false;

  clear() {
    this.parts.clear();
    this.exactLabels.clear();
    this.ipv4Addresses.clear();
    this.ipv6Addresses.clear();
    this.partsLength = 0;
    this.limited = false;
  }

  private withhold() {
    this.clear();
    this.limited = true;
    return false;
  }

  private reserve(length: number) {
    if (this.parts.size + this.exactLabels.size + this.ipv4Addresses.size + this.ipv6Addresses.size === privatePartLimit ||
        this.partsLength + length > privatePartsLengthLimit) return false;
    this.partsLength += length;
    return true;
  }

  retain(endpoints: readonly EndpointObservation[]) {
    if (this.limited) return false;
    let scanned = 0;
    for (const field of topologyPrivateFields(endpoints)) {
      const opaque = typeof field !== "string";
      const value = opaque ? field.stableID : field;
      if (++scanned > privateFieldLimit || value.length > privateFieldLength) return this.withhold();
      for (const part of privateLabelParts(value)) {
        if (typeof part !== "string") {
          if ("exact" in part) {
            if (!this.exactLabels.has(part.exact)) {
              if (!this.reserve(part.exact.length)) return this.withhold();
              this.exactLabels.add(part.exact);
            }
            continue;
          }
          const addresses = part.family === 4 ? this.ipv4Addresses : this.ipv6Addresses;
          if (!addresses.has(part.address)) {
            if (!this.reserve(part.address.length)) return this.withhold();
            addresses.add(part.address);
          }
          continue;
        }
        // Scripts without spaces can include a complete identity inside a short label.
        const substring = opaque || part.length >= 4 || part.includes("-") || nonAscii.test(part);
        const previous = this.parts.get(part);
        if (previous === true || previous === substring) continue;
        if (previous === undefined && !this.reserve(part.length)) return this.withhold();
        this.parts.set(part, substring);
      }
    }
    return true;
  }

  allows(label: string) {
    if (this.limited) return false;
    const normalized = normalizedLabel(label).toLowerCase();
    if (normalized.length > endpointTagScanLimit || this.exactLabels.has(normalized.trim()) || ipv4Alias.test(normalized) ||
        expandedIpv6Alias.test(normalized) || compressedIpv6Alias.test(normalized) ||
        hasIpv4Alias(normalized, this.ipv4Addresses))
      return false;
    const words = normalized.split(/[^a-z0-9]+/u);
    if (hasIpv6Alias(words, this.ipv6Addresses)) return false;
    for (const [part, substring] of this.parts) {
      if (substring ? normalized.includes(part) : words.includes(part)) return false;
    }
    return true;
  }
}

function displayKey(tag: string) {
  return normalizedLabel(tag).replace(/\s+/gu, " ");
}

export function createTailscaleLabelRedactor(effectiveBearer: string, redact: (value: string) => string) {
  const rendered = (value: string) => displayKey(plainLog(visibleLabel(value)).replace(/[\p{Cc}\p{Cf}]/gu, " ")).trim();
  const alias = rendered(effectiveBearer);
  return (value: string) => {
    const exact = redact(value);
    return exact === value && alias && rendered(value).includes(alias) ? "[redacted]" : exact;
  };
}

export function hasUnnamedHeadingCollision(
  endpoints: readonly TailscaleEndpoint[] | undefined, tag: string, unnamedHeading: string,
) {
  // The projector already checks collisions between explicit labels. Include the page's localized fallback.
  return displayKey(tag) === displayKey(unnamedHeading) && endpoints?.some((row) => !row.tag) === true;
}

function displayEndpointTag(tag: string, redact: (value: string) => string) {
  if (tag.length > endpointTagScanLimit) return "[redacted]";
  const visible = visibleLabel(tag);
  if (visible !== tag && redact(tag) !== tag) return "[redacted]";
  return safeNativeText(visible, redact, 160, (text) => {
    // Repair percent escapes split by hidden characters without changing displayed text.
    return plainLog(visibleLabel(text)).replace(/%[\p{Cc}\p{Cf}]*([\da-f])[\p{Cc}\p{Cf}]*([\da-f])/giu, "%$1$2");
  });
}

export function tailscaleEndpoints(
  endpoints: readonly EndpointObservation[],
  redact: (value: string) => string,
  registerReadTarget?: (tag: string, unread: number) => number,
  privacy = new TailscaleTopologyPrivacy(),
): TailscaleEndpoint[] {
  const canProject = privacy.retain(endpoints);
  const redactLabel = (value: string) => {
    const visible = visibleLabel(value);
    if (/tskey-[\w-]+/iu.test(visible) || !privacy.allows(value) ||
        (visible !== value && redact(visible) !== visible)) return "[redacted]";
    return redact(value);
  };
  const cleanName = (name: string) => shortName.test(name) && safeNativeText(name, redactLabel, 63) === name
    ? name : undefined;
  const remaining = { peers: TAILSCALE_PEER_LIMIT, groups: TAILSCALE_GROUP_LIMIT };
  const bounded = endpoints.slice(0, TAILSCALE_ENDPOINT_LIMIT);
  const rows = bounded.map<TailscaleEndpoint>((endpoint) => {
    const { endpointTag, backendState } = endpoint;
    const state = Object.hasOwn(tailscaleStateLabels, backendState) ? backendState as BackendState : "Unknown";
    const tag = endpointTag ? displayEndpointTag(endpointTag, redactLabel) : "";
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
  let exitMatches = exitNode?.stableID && self?.stableID === exitNode.stableID ? 1 : 0;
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

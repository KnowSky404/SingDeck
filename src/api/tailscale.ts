import type { TailscaleEndpointStatus } from "@/proto/daemon/started_service_pb";
import { safeNativeText } from "./notifications";

export const TAILSCALE_ENDPOINT_LIMIT = 64;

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
export type TailscaleEndpoint = Readonly<{
  tag: string;
  state: BackendState;
  unreadFileCount?: number;
  taildropReadTarget?: number;
}>;
type EndpointStatus = Pick<TailscaleEndpointStatus, "endpointTag" | "backendState"> &
  Partial<Pick<TailscaleEndpointStatus, "canShareFiles" | "unreadFileCount">>;

function displayKey(tag: string) {
  return tag.normalize("NFC").replace(/\s+/gu, " ");
}

export function tailscaleEndpoints(
  endpoints: readonly EndpointStatus[],
  redact: (value: string) => string,
  registerReadTarget?: (tag: string, unread: number) => number,
): TailscaleEndpoint[] {
  const redactLabel = (value: string) => /tskey-[\w-]+/iu.test(value) ? "[redacted]" : redact(value);
  const bounded = endpoints.slice(0, TAILSCALE_ENDPOINT_LIMIT);
  const rows = bounded.map<TailscaleEndpoint>(({ endpointTag, backendState }) => ({
    tag: safeNativeText(endpointTag, redactLabel, 160),
    state: Object.hasOwn(tailscaleStateLabels, backendState) ? backendState as BackendState : "Unknown",
  }));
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

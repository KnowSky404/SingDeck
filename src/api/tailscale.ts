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
export type TailscaleEndpoint = Readonly<{ tag: string; state: BackendState }>;

export function tailscaleEndpoints(
  endpoints: readonly Pick<TailscaleEndpointStatus, "endpointTag" | "backendState">[],
  redact: (value: string) => string,
): TailscaleEndpoint[] {
  const redactLabel = (value: string) => /tskey-[\w-]+/iu.test(value) ? "[redacted]" : redact(value);
  return endpoints.slice(0, TAILSCALE_ENDPOINT_LIMIT).map(({ endpointTag, backendState }) => ({
    tag: safeNativeText(endpointTag, redactLabel, 160),
    state: Object.hasOwn(tailscaleStateLabels, backendState) ? backendState as BackendState : "Unknown",
  }));
}

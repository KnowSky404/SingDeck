import { Code, ConnectError } from "@connectrpc/connect";
import { createNativeClient, normalizeBearerToken, redactSecret } from "@/api/client";
import { assertCompatible, CompatibilityError } from "@/api/state";
import type { Status } from "@/proto/daemon/started_service_pb";
import { restoreVaultCredential, startVaultCredential, type VaultReference } from "./credential-vault";

const sampleDeadlineMs = 4_500;
const statusIntervalNs = 1_000_000_000n;
type Block = "deferred" | "unavailable";

class OverviewDispatchBlocked extends Error {
  constructor(readonly kind: Block) {
    super();
  }
}

export interface OverviewStatusObservation {
  observedAt: number;
  memory: bigint | undefined;
  goroutines: number | undefined;
  connectionsIn: number | undefined;
  connectionsOut: number | undefined;
  uplinkTotal?: bigint;
  downlinkTotal?: bigint;
}

export type InstanceOverviewResult =
  | { kind: "sampled"; observation: OverviewStatusObservation; version: string; apiVersion: number }
  | { kind: Block | "timed-out" | "unsupported" };

function validCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function projectOverviewStatus(status: Status, observedAt: number): OverviewStatusObservation {
  return {
    observedAt,
    memory: status.memory > 0n ? status.memory : undefined,
    goroutines: validCount(status.goroutines),
    connectionsIn: status.trafficAvailable ? validCount(status.connectionsIn) : undefined,
    connectionsOut: status.trafficAvailable || status.connectionsOut > 0
      ? validCount(status.connectionsOut) : undefined,
    uplinkTotal: status.trafficAvailable && status.uplinkTotal >= 0n ? status.uplinkTotal : undefined,
    downlinkTotal: status.trafficAvailable && status.downlinkTotal >= 0n ? status.downlinkTotal : undefined,
  };
}

async function readInactiveInstance(
  binding: VaultReference,
  blocking: () => Block | undefined,
  signal: AbortSignal,
): Promise<InstanceOverviewResult> {
  signal.throwIfAborted();
  const initialBlock = blocking();
  if (initialBlock) return { kind: initialBlock };
  const credential = await restoreVaultCredential(binding, signal);
  if (!credential) return { kind: "unavailable" };
  const { profile, token } = credential;

  async function admit<T>(start: () => T, scope = signal) {
    let dispatch: { value: T } | undefined;
    const admitted = await startVaultCredential(binding.id, profile, () => {
      scope.throwIfAborted();
      const blocked = blocking();
      if (blocked) throw new OverviewDispatchBlocked(blocked);
      dispatch = { value: start() };
    }, scope).catch((error: unknown) => {
      // Preserve a storage deadline through the transport's error conversion.
      if (error instanceof DOMException && error.name === "TimeoutError")
        throw new ConnectError("", Code.DeadlineExceeded);
      throw error;
    });
    if (!admitted || !dispatch) throw new OverviewDispatchBlocked("unavailable");
    return dispatch;
  }

  const client = createNativeClient(binding.endpoint, token, async (input, init) => {
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const scope = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    // The transport can await serialization before reaching fetch. Admit the actual request here.
    const dispatch = await admit(() => {
      const pending = globalThis.fetch(input, { ...init, signal: scope });
      void pending.catch(() => undefined);
      return pending;
    }, scope);
    return dispatch.value;
  });
  const version = await client.getVersion({}, { signal });
  assertCompatible(version);

  const stream = new AbortController();
  const frames = client.subscribeStatus({ interval: statusIntervalNs }, {
    signal: AbortSignal.any([signal, stream.signal]),
  })[Symbol.asyncIterator]();
  let observation: OverviewStatusObservation;
  try {
    const frame = await frames.next();
    if (frame.done) return { kind: "unavailable" };
    observation = projectOverviewStatus(frame.value, Date.now());
  } finally {
    stream.abort();
    void frames.return?.().catch(() => undefined);
  }

  // A completed response is still obsolete if a peer changed its credential or endpoint.
  await admit(() => undefined);
  signal.throwIfAborted();
  const blocked = blocking();
  if (blocked) return { kind: blocked };
  return {
    kind: "sampled",
    observation,
    version: redactSecret(version.version, normalizeBearerToken(token)).slice(0, 80),
    apiVersion: version.apiVersion,
  };
}

export async function sampleInactiveInstance(
  binding: VaultReference,
  blocking: () => Block | undefined,
  parent: AbortSignal,
): Promise<InstanceOverviewResult> {
  parent.throwIfAborted();
  const deadline = AbortSignal.timeout(sampleDeadlineMs);
  const signal = AbortSignal.any([parent, deadline]);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([readInactiveInstance(binding, blocking, signal), aborted]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    parent.throwIfAborted();
    const { code, cause } = ConnectError.from(error);
    if (deadline.aborted || code === Code.DeadlineExceeded ||
        (error instanceof DOMException && error.name === "TimeoutError")) return { kind: "timed-out" };
    if (cause instanceof OverviewDispatchBlocked) return { kind: cause.kind };
    if (error instanceof CompatibilityError || code === Code.Unimplemented) return { kind: "unsupported" };
    return { kind: "unavailable" };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

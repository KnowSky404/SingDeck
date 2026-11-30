import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNativeClient } from "@/api/client";
import { restoreVaultCredential, startVaultCredential } from "@/features/instances/credential-vault";
import { projectOverviewStatus, sampleInactiveInstance } from "@/features/instances/foreground-overview";
import { defaultProfile, type Profile } from "@/features/instances/profiles";
import { StatusSchema, SubscribeStatusRequestSchema, VersionSchema } from "@/proto/daemon/started_service_pb";

vi.mock("@/api/client", async (original) => {
  const client = await original<typeof import("@/api/client")>();
  return { ...client, createNativeClient: vi.fn(client.createNativeClient) };
});
vi.mock("@/features/instances/credential-vault", () => ({
  restoreVaultCredential: vi.fn(),
  startVaultCredential: vi.fn(),
}));

const binding = {
  id: "saved-1",
  profileId: "test-instance",
  endpoint: "http://127.0.0.1:9090",
  endpointRevision: "1".repeat(32),
};
const profile = { ...defaultProfile, id: binding.profileId, endpoint: binding.endpoint, endpointRevision: binding.endpointRevision };
const version = create(VersionSchema, { version: "1.14.0", apiVersion: 4 });
const fetcher = vi.fn<typeof fetch>();
const restore = vi.mocked(restoreVaultCredential);
const admit = vi.mocked(startVaultCredential);
const unblocked = () => undefined;
let held: boolean;

function method(input: Parameters<typeof fetch>[0]) {
  return new URL(input instanceof Request ? input.url : input).pathname.split("/").at(-1);
}

function frame(payload: Uint8Array, flag = 0) {
  const bytes = new Uint8Array(payload.length + 5);
  bytes[0] = flag;
  new DataView(bytes.buffer).setUint32(1, payload.length);
  bytes.set(payload, 5);
  return bytes;
}

function reply(payload: Uint8Array, finish = true) {
  return new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(frame(payload));
      if (!finish) return;
      stream.enqueue(frame(new TextEncoder().encode("grpc-status: 0\r\n"), 128));
      stream.close();
    },
  }), { headers: { "content-type": "application/grpc-web+proto" } });
}

async function allow(_id: string, _profile: Profile, start: () => void, signal: AbortSignal) {
  expect(signal.aborted).toBe(false);
  held = true;
  try {
    start();
    return true;
  } finally {
    held = false;
  }
}

beforeEach(() => {
  held = false;
  restore.mockReset().mockResolvedValue({ id: binding.id, profile, token: `${version.version} \t` });
  admit.mockReset().mockImplementation(allow);
  vi.mocked(createNativeClient).mockReset();
  vi.stubGlobal("fetch", fetcher.mockReset().mockImplementation(async (input) => {
    expect(held).toBe(true);
    if (method(input) === "GetVersion") return reply(toBinary(VersionSchema, version));
    expect(method(input)).toBe("SubscribeStatus");
    return reply(toBinary(StatusSchema, create(StatusSchema, { memory: 12n, connectionsOut: 2 })), false);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("foreground overview sampling", () => {
  it("projects only observed metrics and honors special zero and unavailable values", () => {
    expect(projectOverviewStatus(create(StatusSchema, {
      memory: 0n, goroutines: -1, connectionsIn: 3, connectionsOut: 2, uplinkTotal: 8n,
    }), 15)).toEqual({
      observedAt: 15, memory: undefined, goroutines: undefined, connectionsIn: undefined,
      connectionsOut: 2, uplinkTotal: undefined, downlinkTotal: undefined,
    });
    expect(projectOverviewStatus(create(StatusSchema, {
      memory: 2n ** 62n, goroutines: 21, trafficAvailable: true,
      connectionsIn: 0, connectionsOut: 0, uplinkTotal: -1n, downlinkTotal: 0n,
    }), 30)).toEqual({
      observedAt: 30, memory: 2n ** 62n, goroutines: 21, connectionsIn: 0,
      connectionsOut: 0, uplinkTotal: undefined, downlinkTotal: 0n,
    });
  });

  it("dispatches only the admitted version and first status frame and hides reflected credentials", async () => {
    const result = await sampleInactiveInstance(binding, unblocked, new AbortController().signal);
    expect(result).toEqual({
      kind: "sampled", version: "[redacted]", apiVersion: 4,
      observation: expect.objectContaining({ memory: 12n, connectionsOut: 2, observedAt: expect.any(Number) }),
    });
    expect(restore).toHaveBeenCalledWith(binding, expect.any(AbortSignal));
    expect(admit).toHaveBeenCalledTimes(3);
    expect(admit.mock.calls.every(([id, admittedProfile, , , startup]) =>
      id === binding.id && admittedProfile === profile && !startup)).toBe(true);
    expect(fetcher.mock.calls.map(([input]) => method(input))).toEqual(["GetVersion", "SubscribeStatus"]);
    const status = fetcher.mock.calls[1][1];
    expect(status?.signal?.aborted).toBe(true);
    expect(fromBinary(SubscribeStatusRequestSchema, (status?.body as Uint8Array).slice(5)).interval)
      .toBe(1_000_000_000n);
  });

  it("defers before reading storage for an initially blocked row", async () => {
    await expect(sampleInactiveInstance(binding, () => "deferred", new AbortController().signal))
      .resolves.toEqual({ kind: "deferred" });
    expect(restore).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("honors loss of authority before Version and a new origin conflict before Status", async () => {
    admit.mockResolvedValueOnce(false);
    await expect(sampleInactiveInstance(binding, unblocked, new AbortController().signal))
      .resolves.toEqual({ kind: "unavailable" });
    expect(fetcher).not.toHaveBeenCalled();
    const blocking = vi.fn<() => "deferred" | undefined>().mockReturnValueOnce(undefined)
      .mockReturnValueOnce(undefined).mockReturnValue("deferred");
    await expect(sampleInactiveInstance(binding, blocking, new AbortController().signal))
      .resolves.toEqual({ kind: "deferred" });
    expect(fetcher.mock.calls.map(([input]) => method(input))).toEqual(["GetVersion"]);
  });

  it("rechecks the binding after the transport has prepared a delayed request", async () => {
    const production = await vi.importActual<typeof import("@/api/client")>("@/api/client");
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    let prepared = false;
    vi.mocked(createNativeClient).mockImplementationOnce((endpoint, token, guardedFetch) =>
      production.createNativeClient(endpoint, token, async (input, init) => {
        if (method(input) === "SubscribeStatus") {
          prepared = true;
          await ready;
        }
        return guardedFetch!(input, init);
      }),
    );
    const result = sampleInactiveInstance(binding, unblocked, new AbortController().signal);
    await vi.waitFor(() => expect(prepared).toBe(true));
    expect(admit).toHaveBeenCalledTimes(1);
    admit.mockResolvedValueOnce(false);
    release();
    await expect(result).resolves.toEqual({ kind: "unavailable" });
    expect(admit).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.map(([input]) => method(input))).toEqual(["GetVersion"]);
  });

  it("discards a completed observation after its saved credential is replaced", async () => {
    admit.mockImplementationOnce(allow).mockImplementationOnce(allow).mockResolvedValueOnce(false);
    await expect(sampleInactiveInstance(binding, unblocked, new AbortController().signal))
      .resolves.toEqual({ kind: "unavailable" });
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

  it("does not request Status for incompatible API metadata", async () => {
    fetcher.mockResolvedValueOnce(reply(toBinary(VersionSchema, create(VersionSchema, { ...version, apiVersion: 3 }))));
    await expect(sampleInactiveInstance(binding, unblocked, new AbortController().signal))
      .resolves.toEqual({ kind: "unsupported" });
    expect(fetcher.mock.calls.map(([input]) => method(input))).toEqual(["GetVersion"]);
  });

  it("returns unavailable without carrying daemon error text", async () => {
    fetcher.mockRejectedValueOnce(new Error("untrusted native error"));
    await expect(sampleInactiveInstance(binding, unblocked, new AbortController().signal))
      .resolves.toEqual({ kind: "unavailable" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reports a timed-out admission through the transport error boundary", async () => {
    admit.mockRejectedValueOnce(new DOMException("storage wait expired", "TimeoutError"));
    await expect(sampleInactiveInstance(binding, unblocked, new AbortController().signal))
      .resolves.toEqual({ kind: "timed-out" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("enforces the per-row deadline even when the pending operation ignores the signal", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    fetcher.mockReturnValueOnce(new Promise(() => {}));
    const result = sampleInactiveInstance(binding, unblocked, new AbortController().signal);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(held).toBe(false);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(4500);
    deadline.abort();
    await expect(result).resolves.toEqual({ kind: "timed-out" });
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("propagates visit cancellation and aborts an in-flight status read", async () => {
    const visit = new AbortController();
    fetcher.mockResolvedValueOnce(reply(toBinary(VersionSchema, version))).mockReturnValueOnce(new Promise(() => {}));
    const result = sampleInactiveInstance(binding, unblocked, visit.signal);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(held).toBe(false);
    visit.abort();
    await expect(result).rejects.toBe(visit.signal.reason);
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(admit).toHaveBeenCalledTimes(2);
  });
});

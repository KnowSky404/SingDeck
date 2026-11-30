import { create, toBinary } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { createNativeClient } from "@/api/client";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { projectTaildropFiles, readTaildropDownload, TAILDROP_DOWNLOAD_LIMIT } from "@/api/taildrop";
import { defaultProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import { DownloadTaildropFileChunkSchema, TaildropFileSchema, TaildropInboxSchema } from "@/proto/daemon/started_service_pb";

it("keeps bounded actionable Taildrop rows with exact identities and drops unsafe or ambiguous names", () => {
  const make = (name: string) => create(TaildropFileSchema, { name, size: 3n, modifiedAt: 10n, senderName: "private sender" });
  const list = Array.from({ length: 101 }, (_, index) => make(`File ${index}.txt`));
  const redact = (value: string) => value.replaceAll("test marker", "[redacted]");
  let sequence = 0;
  const next = () => ++sequence;
  const inbox = projectTaildropFiles([
    ...["../private", "Con.txt", "file\u202Etxt", "test%20marker.txt", "duplicate", "duplicate",
      "tskey-fixture-marker", "x".repeat(161), ". ", "bad.txt\n"].map(make),
    ...list,
  ], new Map(), next, redact);
  expect(inbox.rows).toHaveLength(100);
  expect(inbox.omitted).toBe(11);
  expect(inbox.rows[0]).toEqual({ label: "File 0.txt", id: 1, size: 3n });
  const changed = projectTaildropFiles([
    list[0], { ...list[1], modifiedAt: 11n },
  ], inbox.references, next, redact);
  expect(changed.rows.map(({ id }) => id)).toEqual([1, 101]);
});

it("leaves every visually equivalent Taildrop filename unactionable until its label is unique", () => {
  const composed = "résumé.txt";
  const decomposed = composed.normalize("NFD");
  const exact = "planned café.txt".normalize("NFD");
  const filenames = [composed, decomposed, "a  b.txt", "a b.txt", exact];
  const files = filenames.map((name) => create(TaildropFileSchema, { name, size: 1n, modifiedAt: 2n }));
  let sequence = 0;
  const next = () => ++sequence;
  const identity = (value: string) => value;
  const initial = projectTaildropFiles([files[0]], new Map(), next, identity);
  const updated = projectTaildropFiles(files, initial.references, next, identity);

  expect(composed).not.toBe(decomposed);
  expect(updated.omitted).toBe(4);
  expect(updated.rows).toEqual([{ label: exact, id: 2, size: 1n }]);
  expect([...updated.references.keys()]).toEqual([exact]);
  expect(updated.references.get(exact)?.name).toBe(exact);
});

it("validates the declared length, every data frame, and the completed Taildrop response", async () => {
  const message = (size: bigint, data = new Uint8Array()) => create(DownloadTaildropFileChunkSchema, { size, data });
  async function* stream(...messages: ReturnType<typeof message>[]) {
    yield* messages;
  }
  const signal = new AbortController().signal;
  const bytes = Uint8Array.of(1, 2, 3);
  const data = message(0n, bytes);
  const blob = await readTaildropDownload(stream(message(3n), data), 3n, signal);
  expect(blob.type).toBe("application/octet-stream");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  expect(await readTaildropDownload(stream(message(0n)), 0n, signal)).toHaveProperty("size", 0);
  for (const frames of [[], [data], [message(3n)], [message(3n), data, data], [message(3n), message(0n)]]) {
    await expect(readTaildropDownload(stream(...frames), 3n, signal)).rejects.toMatchObject({ code: Code.DataLoss });
  }
  await expect(readTaildropDownload(stream(), BigInt(TAILDROP_DOWNLOAD_LIMIT + 1), signal))
    .rejects.toMatchObject({ code: Code.DataLoss });
});

it("bounds the native Taildrop envelope before payload read and requires clean final trailers", async () => {
  const frame = (data: Uint8Array, flag = 0, length = data.length) => {
    const result = new Uint8Array(5 + data.length);
    result[0] = flag;
    new DataView(result.buffer).setUint32(1, length);
    result.set(data, 5);
    return result;
  };
  const size = frame(toBinary(DownloadTaildropFileChunkSchema, create(DownloadTaildropFileChunkSchema, { size: 1n })));
  const bytes = frame(toBinary(DownloadTaildropFileChunkSchema, create(DownloadTaildropFileChunkSchema, { data: Uint8Array.of(1) })));
  const trailer = frame(new TextEncoder().encode("grpc-status: 0\r\n"), 0x80);
  const download = (parts: Uint8Array[], cancel = vi.fn()) => {
    const client = createNativeClient("http://127.0.0.1:9090", "", async () => new Response(
      new ReadableStream({
        start(controller) { for (const part of parts) controller.enqueue(part); },
        pull(controller) { controller.close(); },
        cancel,
      }, { highWaterMark: 0 }),
      { headers: { "content-type": "application/grpc-web+proto" } },
    ));
    const signal = new AbortController().signal;
    return readTaildropDownload(client.downloadTaildropFile({ endpointTag: "fixture", name: "fixture.txt" }, { signal }), 1n, signal);
  };
  await expect(download([size.subarray(0, 3), size.subarray(3), bytes, trailer])).resolves.toHaveProperty("size", 1);
  await expect(download([size, bytes])).rejects.toBeDefined();
  await expect(download([size, trailer, bytes])).rejects.toBeDefined();
  const cancel = vi.fn();
  await expect(download([frame(new Uint8Array(), 0, 32 * 1024 + 1)], cancel))
    .rejects.toMatchObject({ code: Code.ResourceExhausted });
  expect(cancel).toHaveBeenCalledOnce();
});

it("sets and enforces the common 10-second unary deadline for Taildrop deletion", async () => {
  vi.useFakeTimers();
  try {
    let wired: RequestInit | undefined;
    const client = createNativeClient("http://127.0.0.1:9090", "", async (_, init) => {
      wired = init;
      await delay(60_000, init!.signal!);
      throw new Error("Synthetic response did not honor cancellation");
    });
    const pending = client.deleteTaildropFile({ endpointTag: "fixture", name: "file.txt" });
    const deadline = expect(pending).rejects.toMatchObject({ code: Code.DeadlineExceeded });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(new Headers(wired?.headers).get("grpc-timeout")).toBe("10000m");
    expect(wired?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(wired?.signal?.aborted).toBe(true);
    await deadline;
  } finally {
    vi.useRealTimers();
  }
});

it("rejects stale Taildrop actions and waits for a live matching inbox after delete acknowledgement", async () => {
  vi.useFakeTimers();
  const client = createMockClient();
  const make = (tag: string, names: string[], modifiedAt: bigint) => create(TaildropInboxSchema, {
    endpointTag: tag,
    files: names.map((name) => ({ name, size: 1n, modifiedAt })),
  });
  const inboxes = [
    make("first", ["fixture", "retained"], 1n),
    make("first", ["fixture", "retained"], 2n),
    make("second", ["fixture", "retained"], 2n),
    make("second", ["retained"], 2n),
  ];
  const remove = vi.fn<typeof client.deleteTaildropFile>((_, options) => client.clearLogs({}, options));
  const stream = vi.fn<typeof client.subscribeTaildropInbox>(async function* (_, options) {
    for (const inbox of inboxes) {
      yield inbox;
      await delay(250, options!.signal!);
    }
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession({ ...client, subscribeTaildropInbox: stream, deleteTaildropFile: remove }, defaultProfile);
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    const oldId = session.getSnapshot().taildropInbox!.files[0].id;
    await vi.advanceTimersByTimeAsync(250);
    await session.deleteTaildrop(oldId);
    expect(remove).not.toHaveBeenCalled();
    const priorEndpointId = session.getSnapshot().taildropInbox!.files[0].id;
    await vi.advanceTimersByTimeAsync(250);
    await session.deleteTaildrop(priorEndpointId);
    expect(remove).not.toHaveBeenCalled();
    const newId = session.getSnapshot().taildropInbox!.files[0].id;
    const deletion = session.deleteTaildrop(newId);
    await vi.advanceTimersByTimeAsync(80);
    expect(remove).toHaveBeenCalledWith({ endpointTag: "second", name: "fixture" }, expect.anything());
    expect(session.getSnapshot().taildropAction).toBe("deleting");
    expect(session.getSnapshot().taildropInbox?.files).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(250);
    await deletion;
    expect(session.getSnapshot().taildropAction).toBe("deleted");
    expect(session.getSnapshot().taildropInbox?.files.map(({ label }) => label)).toEqual(["retained"]);
    session.setDetailChannel("connections");
    expect(stream.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(session.getSnapshot().taildropInbox).toBeUndefined();
    expect(session.getSnapshot().taildropAction).toBeUndefined();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

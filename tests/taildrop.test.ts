import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { createNativeClient } from "@/api/client";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import {
  projectTaildropFiles,
  projectTaildropReceiving,
  readTaildropDownload,
  TAILDROP_DOWNLOAD_LIMIT,
  TAILDROP_SENDER_ID_LIMIT,
} from "@/api/taildrop";
import { defaultProfile } from "@/features/instances/profiles";
import { createMockClient } from "@/mocks/client";
import {
  CancelTaildropReceivingRequestSchema,
  DownloadTaildropFileChunkSchema,
  TaildropFileSchema,
  TaildropInboxSchema,
  TaildropReceivingFileSchema,
  type TaildropInbox,
} from "@/proto/daemon/started_service_pb";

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

function receivingFile(name: string, receivedBytes = 20n, senderID = "node-private-a") {
  return create(TaildropReceivingFileSchema, { name, size: 300n, receivedBytes, senderID, senderName: "Fixture sender" });
}

it("bounds receiving rows and keeps private sender identities out of safe progress labels", () => {
  const composed = "caf\u00e9.dat";
  const redact = (text: string) => text.replaceAll("fixture token", "[redacted]");
  let sequence = 0;
  const unknown = { ...receivingFile("unknown.dat"), size: -1n, senderName: "fixture%20token" };
  const huge = { ...receivingFile("large.dat"), size: 2n ** 62n, receivedBytes: 2n ** 60n, senderName: "node-private-a" };
  const valid = [
    receivingFile("current.dat"), unknown, huge,
    ...Array.from({ length: 98 }, (_, index) => receivingFile(`valid-${index}.dat`)),
  ];
  const invalid = [
    receivingFile(""), receivingFile("spaces.dat "), receivingFile("bad\u202ename"), receivingFile("a/b"),
    receivingFile("secret.dat", 4n, ""), receivingFile("unsafe.dat", 4n, "fixture%20token"),
    receivingFile("too-much.dat", 400n), receivingFile("negative.dat", -1n),
    { ...receivingFile("bad-length.dat"), size: -2n },
    receivingFile("overlap.dat"), receivingFile("overlap.dat", 24n, "other-node"),
    receivingFile(composed), receivingFile(composed.normalize("NFD")),
    receivingFile("two spaces.dat"), receivingFile("two  spaces.dat"),
  ];
  const projected = projectTaildropReceiving([...valid, ...invalid], new Map(), () => ++sequence, redact);
  expect(projected.omitted).toBe(invalid.length + 1);
  expect(projected.rows).toHaveLength(100);
  expect(projected.rows.slice(0, 3)).toEqual([
    { id: 1, label: "current.dat", sender: "Fixture sender", size: 300n, receivedBytes: 20n },
    { id: 2, label: "unknown.dat", receivedBytes: 20n },
    { id: 3, label: "large.dat", size: 2n ** 62n, receivedBytes: 2n ** 60n },
  ]);
  const collisionPastCap = projectTaildropReceiving([
    ...valid, receivingFile("current.dat", 10n, "other-node"),
  ], projected.references, () => ++sequence, redact);
  expect(collisionPastCap.rows.some((row) => row.label === "current.dat")).toBe(false);
  expect(collisionPastCap.rows).toHaveLength(100);
});

it("omits receiving labels that reflect an opaque sender identity", () => {
  const files = [
    receivingFile("file-node-private-a.dat"),
    receivingFile("file-node%2Dprivate%2Da.dat"),
    receivingFile("file-node-private-b.dat"),
    { ...receivingFile("safe.dat", 10n, "node-private-b"), senderName: "node%2Dprivate%2Da" },
  ];
  let sequence = 0;
  const result = projectTaildropReceiving(files, new Map(), () => ++sequence, (text) => text);
  expect(result.rows).toEqual([{ id: 1, label: "safe.dat", receivedBytes: 10n, size: 300n }]);
  expect(result.omitted).toBe(3);
  expect([...result.references.values()].map(({ senderID }) => senderID)).toEqual(["node-private-b"]);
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

it("encodes the exact Taildrop cancellation fields and rejects oversized unary envelopes", async () => {
  const request = { endpointTag: "receiver", senderID: "node-private-a", name: "delimited + caf\u00e9.dat".normalize("NFD") };
  const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
    const body = init?.body as Uint8Array;
    expect(fromBinary(CancelTaildropReceivingRequestSchema, body.subarray(5)))
      .toMatchObject(request);
    const response = new Uint8Array(5);
    new DataView(response.buffer).setUint32(1, 4097);
    return new Response(response, { headers: { "content-type": "application/grpc-web+proto" } });
  });
  const client = createNativeClient("http://127.0.0.1:9090", "", fetch);
  await expect(client.cancelTaildropReceiving(request)).rejects.toMatchObject({ code: Code.ResourceExhausted });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "http://127.0.0.1:9090/daemon.StartedService/CancelTaildropReceiving", expect.anything(),
  );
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

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

type CancelReceiving = ReturnType<typeof createMockClient>["cancelTaildropReceiving"];

function observeTaildropReceiving(cancel: CancelReceiving, initialEndpoint = "receiver") {
  const make = (receiving: TaildropInbox["receiving"], endpointTag = initialEndpoint, names = ["completed.dat"]) => create(TaildropInboxSchema, {
    endpointTag, receiving,
    files: names.map((name) => ({ name, size: 3n, modifiedAt: 1n })),
  });
  let inbox = make([receivingFile("active.dat"), receivingFile("neighbor.dat")]);
  let reports = gate();
  const mock = createMockClient();
  const stream = vi.fn<typeof mock.subscribeTaildropInbox>(async function* (_, options) {
    const signal = options!.signal!;
    const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    while (!signal.aborted) {
      const next = reports.promise;
      yield inbox;
      await Promise.race([next, stopped]);
    }
  });
  const cancelReceiving = vi.fn(cancel);
  const download = vi.fn(mock.downloadTaildropFile);
  const remove = vi.fn<typeof mock.deleteTaildropFile>(async (_, options) => {
    await delay(60_000, options!.signal!);
    return create(EmptySchema);
  });
  const session = new InstanceSession({
    ...mock, subscribeTaildropInbox: stream, cancelTaildropReceiving: cancelReceiving,
    downloadTaildropFile: download, deleteTaildropFile: remove,
  }, defaultProfile);
  const report = (rows: TaildropInbox["receiving"], endpoint?: string, completed?: string[]) => {
    const previous = reports;
    reports = gate();
    inbox = make(rows, endpoint, completed);
    previous.release();
  };
  const visible = () => session.getSnapshot().taildropInbox!;
  return { session, stream, cancelReceiving, download, remove, report, visible };
}

it("keeps a former sender identity out of later receiving and completed labels across a route visit", async () => {
  vi.useFakeTimers();
  const { session, report, visible } = observeTaildropReceiving(async () => create(EmptySchema));
  const observedID = "node-fixture-caf\u00e9";
  const reflectedID = encodeURIComponent(observedID.normalize("NFD"));
  const reflectedName = `file-${reflectedID}.dat`;
  const original = receivingFile("original.dat", 20n, observedID);
  const reflecting = receivingFile(reflectedName, 20n, "node-private-b");
  const senderLabel = { ...receivingFile("safe.dat", 20n, "node-private-b"), senderName: `peer ${reflectedID}` };
  try {
    report([original, reflecting, senderLabel]);
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    expect(visible().receiving.map(({ label }) => label)).toEqual(["original.dat", "safe.dat"]);
    expect(visible().receiving.at(-1)).not.toHaveProperty("sender");

    report([{ ...reflecting, receivedBytes: 21n }, senderLabel]);
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().receiving.map(({ label }) => label)).toEqual(["safe.dat"]);
    expect(visible().receiving[0]).not.toHaveProperty("sender");
    expect(visible().receivingOmitted).toBe(1);

    session.setDetailChannel("connections");
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().receiving.map(({ label }) => label)).toEqual(["safe.dat"]);
    expect(visible().receiving[0]).not.toHaveProperty("sender");

    report([], undefined, [reflectedName, "completed.dat"]);
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().files.map(({ label }) => label)).toEqual(["completed.dat"]);
    expect(visible().omitted).toBe(1);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("fails closed after the retained sender bound and resets only on disconnect", async () => {
  vi.useFakeTimers();
  const { session, report, visible, cancelReceiving, download, remove } = observeTaildropReceiving(async () => create(EmptySchema));
  const observed = Array.from({ length: TAILDROP_SENDER_ID_LIMIT }, (_, index) =>
    receivingFile(`file-${index}.dat`, 20n, `bounded-peer-${index}`));
  try {
    report(observed);
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    expect(visible().receiving).toHaveLength(100);
    const target = visible().receiving[0].id;
    const completed = visible().files[0].id;

    const excess = receivingFile("more.dat", 20n, "bounded-peer-overflow");
    report([observed[0], excess]);
    await vi.advanceTimersByTimeAsync(0);
    await expect(session.cancelTaildropReceiving(target)).resolves.toBe("unavailable");
    await session.downloadTaildrop(completed);
    await session.deleteTaildrop(completed);
    expect(cancelReceiving).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(visible()).toMatchObject({ files: [], omitted: 1, receiving: [], receivingOmitted: 2 });

    report([observed[0]]);
    session.setDetailChannel("connections");
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    expect(visible()).toMatchObject({ files: [], omitted: 1, receiving: [], receivingOmitted: 1 });

    session.disconnect();
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(visible().files.map(({ label }) => label)).toEqual(["completed.dat"]);
    expect(visible().receiving.map(({ label }) => label)).toEqual(["file-0.dat"]);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([true, false])("requires both a cancellation acknowledgement and exact subscribed absence (absence first: %s)", async (absenceFirst) => {
  vi.useFakeTimers();
  const ack = gate();
  const { session, stream, cancelReceiving, download, remove, report, visible } = observeTaildropReceiving(async () => {
    await ack.promise;
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const target = visible().receiving[0].id;
    const completed = visible().files[0].id;
    const neighbor = receivingFile("neighbor.dat", 30n);
    report([neighbor, receivingFile("active.dat", 40n)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().receiving[1]).toMatchObject({ id: target, receivedBytes: 40n });

    const finished = vi.fn();
    const action = session.cancelTaildropReceiving(target).then(finished);
    expect(cancelReceiving).toHaveBeenCalledExactlyOnceWith({
      endpointTag: "receiver", senderID: "node-private-a", name: "active.dat",
    }, { signal: expect.any(AbortSignal), timeoutMs: 5000 });
    await expect(session.cancelTaildropReceiving(target)).resolves.toBe("unavailable");
    await session.downloadTaildrop(completed);
    await session.deleteTaildrop(completed);
    expect(download).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(visible().receiving).toHaveLength(2);

    const absent = () => report([neighbor]);
    if (absenceFirst) absent();
    else ack.release();
    await vi.advanceTimersByTimeAsync(150);
    expect(finished).not.toHaveBeenCalled();
    expect(visible().receiving).toHaveLength(absenceFirst ? 1 : 2);

    if (absenceFirst) ack.release();
    else absent();
    await vi.advanceTimersByTimeAsync(150);
    await action;
    expect(finished).toHaveBeenCalledExactlyOnceWith("absent");
    expect(visible().receiving.map(({ label }) => label)).toEqual(["neighbor.dat"]);
    expect(visible().files.map(({ label }) => label)).toEqual(["completed.dat"]);
    await expect(session.cancelTaildropReceiving(target)).resolves.toBe("stale");
    expect(stream).toHaveBeenCalledTimes(1);
  } finally {
    session.disconnect();
    ack.release();
    vi.useRealTimers();
  }
});

it("rejects progress resets, duplicate labels, unclean endpoints, and stale route targets", async () => {
  vi.useFakeTimers();
  const { session, cancelReceiving, report, visible } = observeTaildropReceiving(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const beforeReset = visible().receiving[0].id;
    report([receivingFile("active.dat", 10n)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(visible().receiving[0].id).toBe(beforeReset);
    await expect(session.cancelTaildropReceiving(beforeReset)).resolves.toBe("stale");
    await vi.advanceTimersByTimeAsync(150);

    const beforeAmbiguous = visible().receiving[0].id;
    expect(beforeAmbiguous).toBeGreaterThan(beforeReset);
    report([receivingFile("active.dat", 11n), receivingFile("active.dat", 11n, "other-node")]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(session.cancelTaildropReceiving(beforeAmbiguous)).resolves.toBe("stale");
    expect(visible().receiving).toEqual([]);

    report([receivingFile("active.dat", 12n)], " receiver");
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().receivingOmitted).toBe(1);
    expect(visible().files.map(({ label }) => label)).toEqual(["completed.dat"]);
    await expect(session.cancelTaildropReceiving(beforeAmbiguous)).resolves.toBe("unavailable");

    report([receivingFile("active.dat", 12n)]);
    await vi.advanceTimersByTimeAsync(150);
    const beforeRoute = visible().receiving[0].id;
    session.setDetailChannel("connections");
    await expect(session.cancelTaildropReceiving(beforeRoute)).resolves.toBe("unavailable");
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    expect(visible().receiving[0].id).toBeGreaterThan(beforeRoute);
    await expect(session.cancelTaildropReceiving(beforeRoute)).resolves.toBe("stale");
    expect(cancelReceiving).not.toHaveBeenCalled();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("keeps a raw present target unconfirmed through projection ambiguity and a confirmation deadline", async () => {
  vi.useFakeTimers();
  const { session, cancelReceiving, report, visible } = observeTaildropReceiving(async () => create(EmptySchema));
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const target = visible().receiving[0].id;
    const timedOut = session.cancelTaildropReceiving(target);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(timedOut).resolves.toBe("unconfirmed");
    expect(visible().receiving[0].id).toBe(target);

    const ambiguous = session.cancelTaildropReceiving(target);
    report([receivingFile("active.dat", 22n), receivingFile("active.dat", 22n, "other-node")]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(ambiguous).resolves.toBe("unconfirmed");
    expect(visible().receiving).toEqual([]);
    expect(cancelReceiving.mock.calls[1][1]?.signal?.aborted).toBe(true);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("keeps a completed-file deletion exclusive and cancels the active unary when the inbox route exits", async () => {
  vi.useFakeTimers();
  const { session, cancelReceiving, remove, report, visible } = observeTaildropReceiving(async (_, options) => {
    await delay(60_000, options!.signal!);
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const completed = session.deleteTaildrop(visible().files[0].id);
    await expect(session.cancelTaildropReceiving(visible().receiving[0].id)).resolves.toBe("unavailable");
    expect(cancelReceiving).not.toHaveBeenCalled();
    session.setDetailChannel("connections");
    await completed;
    expect(remove.mock.calls[0][1]?.signal?.aborted).toBe(true);

    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    const pending = session.cancelTaildropReceiving(visible().receiving[0].id);
    session.setDetailChannel("connections");
    report([]);
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe("unconfirmed");
    expect(cancelReceiving).toHaveBeenCalledTimes(1);
    expect(cancelReceiving.mock.calls[0][1]?.signal?.aborted).toBe(true);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("honors a UI visit that has expired even when the session detail scope remains open", async () => {
  vi.useFakeTimers();
  const visit = new AbortController();
  const { session, stream, cancelReceiving, report, visible } = observeTaildropReceiving(async (_, options) => {
    await delay(60_000, options!.signal!);
    return create(EmptySchema);
  });
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const target = visible().receiving[0].id;
    await expect(session.cancelTaildropReceiving(target, AbortSignal.abort())).resolves.toBe("stale");
    expect(cancelReceiving).not.toHaveBeenCalled();

    const pending = session.cancelTaildropReceiving(target, visit.signal);
    visit.abort();
    expect(cancelReceiving.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(stream.mock.calls[0][1]?.signal?.aborted).toBe(false);
    report([]);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe("unconfirmed");
    expect(cancelReceiving).toHaveBeenCalledOnce();
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it.each([
  [Code.Unimplemented, "unavailable"],
  [Code.PermissionDenied, "unavailable"],
  [Code.DeadlineExceeded, "unconfirmed"],
  [Code.Internal, "failed"],
] as const)("returns a fixed outcome for receiving cancellation error %s", async (code, outcome) => {
  vi.useFakeTimers();
  const { session, cancelReceiving, visible } = observeTaildropReceiving(async () => {
    throw new ConnectError("nonpublic sender and file details", code);
  });
  try {
    session.connect();
    session.setDetailChannel("taildrop");
    await vi.advanceTimersByTimeAsync(500);
    const target = visible().receiving[0].id;
    await expect(session.cancelTaildropReceiving(target)).resolves.toBe(outcome);
    expect(visible().receiving[0].id).toBe(target);
    expect(cancelReceiving).toHaveBeenCalledOnce();
    expect(JSON.stringify(session.getSnapshot().streamErrors)).not.toContain("nonpublic sender");
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

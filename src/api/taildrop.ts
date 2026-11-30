import { Code, ConnectError } from "@connectrpc/connect";
import type { DownloadTaildropFileChunk, TaildropFile, TaildropReceivingFile } from "@/proto/daemon/started_service_pb";
import { safeNativeText } from "./notifications";

export const TAILDROP_DOWNLOAD_LIMIT = 8 * 1024 * 1024;
export const TAILDROP_SENDER_ID_LIMIT = 256;
const TAILDROP_INBOX_LIMIT = 100;
const TAILDROP_NAME_LIMIT = 160;
const unsafeName = /[\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[. ]$/u;
const reservedName = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu;

export type TaildropRow = {
  id: number;
  label: string;
  size: bigint;
};
export type TaildropReceivingRow = {
  id: number;
  label: string;
  sender?: string;
  size?: bigint;
  receivedBytes: bigint;
};
export type TaildropInboxView = {
  endpoint: string;
  files: TaildropRow[];
  omitted: number;
  receiving: TaildropReceivingRow[];
  receivingOmitted: number;
};
export type TaildropActionState =
  | "downloading" | "ready" | "canceled" | "download-failed"
  | "deleting" | "deleted" | "delete-unconfirmed";

export function taildropLabel(value: string, redact: (value: string) => string) {
  return safeNativeText(value, (text) => /tskey-[\w-]+/iu.test(text) ? "[redacted]" : redact(text), TAILDROP_NAME_LIMIT);
}

function taildropDisplayKey(name: string) {
  // Canonical Unicode aliases and collapsed spaces can appear as the same label.
  return name.normalize("NFC").replace(/\s+/gu, " ");
}

function isTaildropFilename(name: string, redact: (value: string) => string) {
  return name.length > 0 && name.length <= TAILDROP_NAME_LIMIT && name !== "[redacted]" &&
    !unsafeName.test(name) && !reservedName.test(name.split(".", 1)[0].trimEnd()) &&
    new TextEncoder().encode(name).byteLength <= 240 &&
    taildropLabel(name, redact) === name;
}

export function retainTaildropSenderIDs(ids: Set<string>, files: readonly TaildropReceivingFile[]) {
  for (const { senderID } of files) {
    if (!senderID) continue;
    if (senderID.length > TAILDROP_NAME_LIMIT) return false;
    const id = senderID.normalize("NFC");
    if (ids.has(id)) continue;
    if (ids.size >= TAILDROP_SENDER_ID_LIMIT || id.length > TAILDROP_NAME_LIMIT) return false;
    ids.add(id);
  }
  return true;
}

export function redactTaildropSenderIDs(ids: ReadonlySet<string>, redact: (value: string) => string) {
  return (text: string) => {
    const canonical = text.normalize("NFC");
    for (const id of ids) if (canonical.includes(id)) return "[redacted]";
    return redact(text);
  };
}

function ambiguousTaildropLabels(files: readonly { name: string }[]) {
  const ambiguousLabels = new Set<string>();
  const distinctLabels = new Set<string>();
  for (const { name } of files) {
    const label = taildropDisplayKey(name);
    if (distinctLabels.has(label)) ambiguousLabels.add(label);
    else distinctLabels.add(label);
  }
  return ambiguousLabels;
}

export type TaildropReference = Pick<TaildropFile, "name" | "size" | "modifiedAt"> & { id: number };

export function projectTaildropFiles(
  files: readonly TaildropFile[],
  previous: ReadonlyMap<string, TaildropReference>,
  nextId: () => number,
  redact: (value: string) => string,
) {
  const ambiguousLabels = ambiguousTaildropLabels(files);
  const references = new Map<string, TaildropReference>();
  for (const { name, size, modifiedAt } of files) {
    if (references.size === TAILDROP_INBOX_LIMIT) break;
    if (ambiguousLabels.has(taildropDisplayKey(name)) || size < 0n || !isTaildropFilename(name, redact)) continue;
    const last = previous.get(name);
    const current = last?.size === size && last.modifiedAt === modifiedAt
      ? last : { id: nextId(), name, size, modifiedAt };
    references.set(name, current);
  }

  return {
    references,
    rows: [...references.values()].map(({ id, name, size }) => ({ id, label: name, size })),
    omitted: files.length - references.size,
  };
}

export type TaildropReceivingReference = Pick<TaildropReceivingFile, "name" | "senderID" | "receivedBytes"> &
  Pick<TaildropReceivingRow, "id" | "sender" | "size">;

export function projectTaildropReceiving(
  files: readonly TaildropReceivingFile[],
  previous: ReadonlyMap<string, TaildropReceivingReference>,
  nextId: () => number,
  redact: (value: string) => string,
  redactLabel?: (value: string) => string,
) {
  // Names colliding in the full frame remain ambiguous even outside the display limit.
  const ambiguousLabels = ambiguousTaildropLabels(files);
  const references = new Map<string, TaildropReceivingReference>();
  if (!redactLabel) {
    const senderIDs = new Set<string>();
    if (!retainTaildropSenderIDs(senderIDs, files)) return { references, rows: [], omitted: files.length };
    redactLabel = redactTaildropSenderIDs(senderIDs, redact);
  }
  for (const { name, senderID, senderName, receivedBytes, size } of files) {
    if (references.size === TAILDROP_INBOX_LIMIT) break;
    if (
      ambiguousLabels.has(taildropDisplayKey(name)) ||
      !isTaildropFilename(name, redactLabel) || !isTaildropFilename(senderID, redact) ||
      size < -1n || receivedBytes < 0n || (size >= 0n && receivedBytes > size)
    ) continue;
    const label = taildropLabel(senderName, redactLabel);
    const sender = label && label !== "[redacted]" ? label : undefined;
    // v1.14.0 reports -1 when the sender did not declare an HTTP content length.
    const total = size === -1n ? undefined : size;
    const key = JSON.stringify([senderID, name]);
    const last = previous.get(key);
    const id = last && last.sender === sender && last.size === total && last.receivedBytes <= receivedBytes
      ? last.id : nextId();
    references.set(key, { id, name, senderID, sender, size: total, receivedBytes });
  }
  return {
    references,
    rows: [...references.values()].map<TaildropReceivingRow>(({ id, name, sender, size, receivedBytes }) => ({
      id, label: name, ...(sender && { sender }), ...(size !== undefined && { size }), receivedBytes,
    })),
    omitted: files.length - references.size,
  };
}

export async function readTaildropDownload(
  chunks: AsyncIterable<DownloadTaildropFileChunk>,
  expectedSize: bigint,
  signal: AbortSignal,
): Promise<Blob> {
  const invalid = () => new ConnectError("Unexpected Taildrop file size", Code.DataLoss);
  if (expectedSize < 0n || expectedSize > BigInt(TAILDROP_DOWNLOAD_LIMIT)) throw invalid();

  let buffer: Uint8Array<ArrayBuffer> | undefined;
  let offset = 0;
  for await (const { size, data } of chunks) {
    signal.throwIfAborted();
    if (!buffer) {
      // A zero-byte file starts with the empty Protobuf size message.
      if (size !== expectedSize || data.byteLength !== 0) throw invalid();
      buffer = new Uint8Array(Number(expectedSize));
    } else {
      if (size !== 0n || !data.byteLength || offset + data.byteLength > buffer.byteLength) throw invalid();
      buffer.set(data, offset);
      offset += data.byteLength;
    }
  }
  signal.throwIfAborted();
  if (!buffer || offset !== buffer.byteLength) throw invalid();
  return new Blob([buffer], { type: "application/octet-stream" });
}

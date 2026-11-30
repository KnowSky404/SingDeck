import { Code, ConnectError } from "@connectrpc/connect";
import { TAILDROP_DOWNLOAD_LIMIT } from "./taildrop";

export const TAILSCALE_STATUS_FRAME_LIMIT = 4 * 1024 * 1024;

export class GrpcWebResponseLimitError extends ConnectError {
  constructor() {
    super("gRPC-Web response exceeded its byte limit", Code.ResourceExhausted);
  }
}

const limits = {
  SubscribeUSBIPServerStatus: { frame: 256 * 1024, total: Infinity },
  SubscribeTailscaleStatus: { frame: TAILSCALE_STATUS_FRAME_LIMIT, total: Infinity },
  SubscribeTaildropInbox: { frame: 256 * 1024, total: Infinity },
  DownloadTaildropFile: { frame: 32 * 1024, total: TAILDROP_DOWNLOAD_LIMIT + 128 * 1024 },
  DeleteTaildropFile: { frame: 4096, total: 8192 },
  CancelTaildropReceiving: { frame: 4096, total: 8192 },
} as const;

export function limitGrpcWebResponse(url: RequestInfo | URL, response: Response): Response {
  if (typeof url !== "string" || !response.ok || !response.body) return response;
  const method = url.split("/").pop();
  if (!method || !Object.hasOwn(limits, method)) return response;
  const limit = limits[method as keyof typeof limits];
  const reader = response.body.getReader();
  let chunk: Uint8Array | undefined;
  let offset = 0;
  let total = 0;
  let trailer = false;

  async function fill(buffer: Uint8Array, start: number) {
    let written = start;
    while (written < buffer.byteLength) {
      if (!chunk || offset === chunk.byteLength) {
        const next = await reader.read();
        if (next.done) break;
        chunk = next.value;
        offset = 0;
      }
      const count = Math.min(buffer.byteLength - written, chunk.byteLength - offset);
      buffer.set(chunk.subarray(offset, offset + count), written);
      written += count;
      offset += count;
    }
    return written;
  }

  // ConnectRPC's browser transport has no configurable pre-decode frame budget.
  // Forward one validated binary envelope per pull and let ConnectRPC parse its payload.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const header = new Uint8Array(5);
        const count = await fill(header, 0);
        if (!count) {
          reader.releaseLock();
          controller.close();
          return;
        }
        if (count !== header.byteLength || trailer || (header[0] !== 0 && header[0] !== 0x80))
          throw new ConnectError("Invalid gRPC-Web response frame", Code.DataLoss);
        trailer = header[0] === 0x80;
        const length = new DataView(header.buffer).getUint32(1);
        total += header.byteLength + length;
        if (length > limit.frame || total > limit.total)
          throw new GrpcWebResponseLimitError();
        const frame = new Uint8Array(header.byteLength + length);
        frame.set(header);
        if (await fill(frame, header.byteLength) !== frame.byteLength)
          throw new ConnectError("Incomplete gRPC-Web response frame", Code.DataLoss);
        controller.enqueue(frame);
      } catch (error) {
        controller.error(error);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    cancel: (reason) => reader.cancel(reason).finally(() => reader.releaseLock()),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

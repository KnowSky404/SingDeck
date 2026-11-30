import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  CancelTaildropReceivingRequestSchema,
  ConnectionEventsSchema,
  DeleteTaildropFileRequestSchema,
  DownloadTaildropFileChunkSchema,
  DownloadTaildropFileRequestSchema,
  ServiceStatus_Type,
  ServiceStatusSchema,
  StartedAtSchema,
  SubscribeTaildropInboxRequestSchema,
  TaildropInboxSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

test.use({ trace: "off" });

function frame(payload: Uint8Array, flag = 0) {
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function readRequest(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const packet = Buffer.concat(chunks);
  if (packet[0] !== 0 || packet.length < 5 || packet.readUInt32BE(1) !== packet.length - 5) {
    throw new Error("Expected one uncompressed gRPC-Web request frame.");
  }
  return packet.subarray(5);
}

type InboxState = "initial" | "replacement" | "deleted" | "absent" | "empty" | "limits" |
  "receiving-replaced" | "receiving-canceled";

function createTaildropFixture(origin: string, initialState: InboxState = "initial") {
  const token = randomBytes(24).toString("hex");
  const privateMarker = "synthetic-taildrop-private";
  const endpointTag = "fixture-taildrop";
  const name = "fixture.txt";
  const otherName = "other.txt";
  const receiving = {
    name: "incoming-photo.jpg", size: 500n, receivedBytes: 5n,
    senderID: `${privateMarker}-receiving-id`, senderName: "Photo sender",
  };
  const adjacent = {
    name: "incoming-notes.txt", size: -1n, receivedBytes: 12n,
    senderID: `${privateMarker}-notes-id`, senderName: "Notes sender",
  };
  const replacementSenderID = `${privateMarker}-replacement-id`;
  const overLimitSize = 8n * 1024n * 1024n + 1n;
  const payload = Buffer.from("Only synthetic Taildrop bytes.\n");
  const empty = frame(new Uint8Array());
  const ok = frame(Buffer.from("grpc-status: 0\r\n"), 0x80);
  const unsupported = frame(Buffer.from("grpc-status: 12\r\n"), 0x80);
  const downloadFrame = (value: { size?: bigint; data?: Uint8Array }) =>
    frame(toBinary(DownloadTaildropFileChunkSchema, create(DownloadTaildropFileChunkSchema, value)));
  const streams = new Map([
    ["SubscribeServiceStatus", frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED })))],
    ["SubscribeStatus", empty],
    ["SubscribeGroups", empty],
    ["SubscribeLog", empty],
    ["SubscribeConnections", frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true })))],
  ]);
  const unary = new Map([
    ["GetVersion", frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 })))],
    ["GetStartedAt", frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1_700_000_000n })))],
    ["GetDefaultLogLevel", empty],
    ["GetDeprecatedWarnings", empty],
  ]);

  const inboxRequests: string[] = [];
  const downloads: { endpointTag: string; name: string }[] = [];
  const deletions: { endpointTag: string; name: string }[] = [];
  const receivingCancellations: { endpointTag: string; senderID: string; name: string }[] = [];
  const unexpectedTaildropRpcs: string[] = [];
  let inbox: ServerResponse | undefined;
  let pendingDelete: ServerResponse | undefined;
  let pendingReceivingCancellation: ServerResponse | undefined;
  let inboxState = initialState;
  let inboxCanceled = false;
  let downloadCanceled = false;
  let abandonedReceivingCancellations = 0;
  let fixtureFailed = false;
  const publishInbox = (state: InboxState) => {
    const stream = inbox;
    if (!stream) throw new Error("Expected a live test inbox.");
    inboxState = state;
    const publish = (value: MessageInitShape<typeof TaildropInboxSchema>) =>
      stream.write(frame(toBinary(TaildropInboxSchema, create(TaildropInboxSchema, value))));
    if (state === "absent" || state === "empty") {
      publish({ endpointTag: state === "empty" ? endpointTag : "" });
      return;
    }
    const current = {
      name, size: BigInt(payload.length + (state === "replacement" ? 1 : 0)),
      modifiedAt: state === "replacement" ? 1_700_000_001n : 1_700_000_000n,
      senderName: `${privateMarker}-completed-sender`,
    };
    publish({
      endpointTag,
      files: [
        ...(state === "deleted" ? [] : [current]),
        { name: otherName, size: state === "limits" ? overLimitSize : 3n, modifiedAt: 1_700_000_002n },
        { name: `${privateMarker}/unsafe.txt`, size: 1n, modifiedAt: 1_700_000_003n },
        { name: "résumé.txt", size: 2n, modifiedAt: 1_700_000_004n },
        { name: "résumé.txt".normalize("NFD"), size: 2n, modifiedAt: 1_700_000_004n },
      ],
      receiving: [
        ...(state === "receiving-canceled" ? [] : [state === "receiving-replaced"
          ? { ...receiving, senderID: replacementSenderID } : receiving]),
        adjacent,
      ],
    });
  };
  const acknowledgeDelete = () => {
    if (!pendingDelete) throw new Error("Expected a pending test deletion.");
    pendingDelete.end(Buffer.concat([empty, ok]));
    pendingDelete = undefined;
  };
  const acknowledgeReceivingCancellation = () => {
    if (!pendingReceivingCancellation) throw new Error("Expected a pending test cancellation.");
    pendingReceivingCancellation.end(Buffer.concat([empty, ok]));
    pendingReceivingCancellation = undefined;
  };

  const respond = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Grpc-Web, X-User-Agent, Grpc-Timeout");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}`) {
      return response.writeHead(401).end();
    }

    const prefix = "/daemon.StartedService/";
    const method = request.url?.startsWith(prefix) ? request.url.slice(prefix.length) : "";
    response.writeHead(200, { "Content-Type": "application/grpc-web+proto" });
    if (method === "SubscribeTaildropInbox") {
      const body = fromBinary(SubscribeTaildropInboxRequestSchema, await readRequest(request));
      inboxRequests.push(body.endpointTag);
      inbox = response;
      response.once("close", () => { inboxCanceled = true; });
      publishInbox(initialState);
      return;
    }
    if (method === "DownloadTaildropFile") {
      const body = fromBinary(DownloadTaildropFileRequestSchema, await readRequest(request));
      downloads.push({ endpointTag: body.endpointTag, name: body.name });
      if (body.name === otherName) {
        response.once("close", () => { downloadCanceled = true; });
        response.write(downloadFrame({ size: 3n }));
        return;
      }
      return response.end(Buffer.concat([
        downloadFrame({ size: BigInt(payload.length) }),
        downloadFrame({ data: payload.subarray(0, 6) }),
        ...(inboxState === "limits" ? [] : [downloadFrame({ data: payload.subarray(6) })]),
        ok,
      ]));
    }
    if (method === "DeleteTaildropFile") {
      const body = fromBinary(DeleteTaildropFileRequestSchema, await readRequest(request));
      deletions.push({ endpointTag: body.endpointTag, name: body.name });
      pendingDelete = response;
      return;
    }
    if (method === "CancelTaildropReceiving") {
      const body = fromBinary(CancelTaildropReceivingRequestSchema, await readRequest(request));
      receivingCancellations.push({ endpointTag: body.endpointTag, senderID: body.senderID, name: body.name });
      pendingReceivingCancellation = response;
      response.once("close", () => {
        if (!response.writableFinished) abandonedReceivingCancellations++;
        if (pendingReceivingCancellation === response) pendingReceivingCancellation = undefined;
      });
      response.flushHeaders();
      return;
    }
    if (method.includes("Taildrop")) unexpectedTaildropRpcs.push(method);
    request.resume();
    const stream = streams.get(method);
    if (stream) {
      if (method === "SubscribeStatus") {
        const heartbeat = setInterval(() => response.write(stream), 1000);
        response.once("close", () => clearInterval(heartbeat));
      }
      response.write(stream);
      return;
    }
    const message = unary.get(method);
    return response.end(message ? Buffer.concat([message, ok]) : unsupported);
  };
  const server = createServer((request, response) => {
    void respond(request, response).catch(() => {
      fixtureFailed = true;
      response.destroy();
    });
  });
  return {
    server, token, privateMarker, endpointTag, name, otherName, overLimitSize, payload, receiving, adjacent, replacementSenderID,
    inboxRequests, downloads, deletions, unexpectedTaildropRpcs, publishInbox, acknowledgeDelete,
    receivingCancellations, acknowledgeReceivingCancellation,
    abandonedReceivingCancellations: () => abandonedReceivingCancellations,
    inboxCanceled: () => inboxCanceled, downloadCanceled: () => downloadCanceled, failed: () => fixtureFailed,
  };
}

async function openTaildrop(page: Page, fixture: ReturnType<typeof createTaildropFixture>) {
  fixture.server.listen(0, "127.0.0.1");
  await once(fixture.server, "listening");
  const address = fixture.server.address();
  if (!address || typeof address === "string") throw new Error("The fixture port is unavailable.");
  await page.goto("/#/settings");
  await page.getByRole("textbox", { name: "API endpoint", exact: true }).fill(`http://127.0.0.1:${address.port}`);
  await page.getByLabel("Bearer token", { exact: true }).fill(fixture.token);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const entry = page.getByRole("link", { name: "Taildrop inbox", exact: true });
  await expect(entry).toBeVisible();
  expect(fixture.inboxRequests).toEqual([]);
  await entry.press("Enter");
  await expect(page).toHaveURL(/#\/settings\/taildrop$/);
  await expect(page.getByRole("heading", { name: "Taildrop inbox", level: 1 })).toBeFocused();
  return entry;
}

function closeFixture(fixture: ReturnType<typeof createTaildropFixture>) {
  return new Promise<void>((closed) => {
    fixture.server.close(() => closed());
    fixture.server.closeAllConnections();
  });
}

async function expectPrivateFieldsHidden(page: Page, fixture: ReturnType<typeof createTaildropFixture>) {
  expect(await page.evaluate(([marker, secret]) => {
    const publicState = [document.body.innerHTML, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
    return publicState.some((text) => text.includes(marker) || text.includes(secret));
  }, [fixture.privateMarker, fixture.token])).toBe(false);
}

test("downloads a completed Taildrop file and waits for a current inbox to confirm deletion", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const fixture = createTaildropFixture(new URL(baseURL).origin);
  try {
    const entry = await openTaildrop(page, fixture);
    const row = page.getByRole("listitem").filter({ hasText: fixture.name });
    const other = page.getByRole("listitem").filter({ hasText: fixture.otherName });
    await expect(row.getByText(fixture.name, { exact: true })).toBeVisible();
    await expect(row.getByText(`${fixture.payload.length} bytes`, { exact: true })).toBeVisible();
    await expect(other).toBeVisible();
    await expect(page.getByText("3 inbox files could not be displayed.", { exact: true })).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "résumé.txt" })).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: "résumé.txt".normalize("NFD") })).toHaveCount(0);
    expect(fixture.inboxRequests).toEqual([""]);
    await expectPrivateFieldsHidden(page, fixture);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    let downloadEvents = 0;
    page.on("download", () => { downloadEvents++; });
    await row.getByRole("button", { name: "Download", exact: true }).click();
    const save = page.getByRole("button", { name: "Save file", exact: true });
    await expect(save).toBeEnabled();
    expect(downloadEvents).toBe(0);
    expect(fixture.downloads).toEqual([{ endpointTag: fixture.endpointTag, name: fixture.name }]);
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    expect(download.suggestedFilename()).toBe(`${fixture.name}.download`);
    expect(await readFile(await download.path())).toEqual(fixture.payload);

    const dialog = page.getByRole("dialog", { name: "Delete inbox file?", exact: true });
    const confirm = dialog.getByRole("button", { name: "Delete file", exact: true });
    const remove = row.getByRole("button", { name: "Delete", exact: true });
    await remove.click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await expect(confirm).toBeEnabled();
    fixture.publishInbox("replacement");
    await expect(dialog).toBeHidden();
    await expect(row.getByText(`${fixture.payload.length + 1} bytes`, { exact: true })).toBeVisible();
    expect(fixture.deletions).toEqual([]);

    await remove.click();
    const acknowledgment = page.waitForResponse((response) => response.url().endsWith("/DeleteTaildropFile"));
    await confirm.click();
    await expect.poll(() => fixture.deletions).toEqual([{ endpointTag: fixture.endpointTag, name: fixture.name }]);
    const waiting = page.getByRole("status").filter({ hasText: "Waiting for the inbox to confirm deletion…" });
    const gone = page.getByRole("status").filter({ hasText: "The file is no longer listed in this inbox." });
    await expect(waiting).toBeVisible();
    fixture.acknowledgeDelete();
    await (await acknowledgment).finished();
    await expect(waiting).toBeVisible();
    await expect(gone).toHaveCount(0);
    await expect(row).toBeVisible();
    await expect(remove).toBeDisabled();
    fixture.publishInbox("deleted");
    await expect(row).toHaveCount(0);
    await expect(gone).toBeVisible();
    await expect(other).toBeVisible();

    await other.getByRole("button", { name: "Download", exact: true }).click();
    await expect.poll(() => fixture.downloads.at(-1)).toEqual({ endpointTag: fixture.endpointTag, name: fixture.otherName });
    await page.goBack();
    await expect(entry).toBeVisible();
    await expect.poll(fixture.inboxCanceled).toBe(true);
    await expect.poll(fixture.downloadCanceled).toBe(true);
    expect(downloadEvents).toBe(1);
    expect(fixture.unexpectedTaildropRpcs).toEqual([]);
    expect(fixture.failed()).toBe(false);
  } finally {
    await closeFixture(fixture);
  }
});

test("distinguishes an empty Taildrop inbox and never saves an over-limit or incomplete file", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const fixture = createTaildropFixture(new URL(baseURL).origin, "absent");
  try {
    await openTaildrop(page, fixture);
    await expect(page.getByRole("status").filter({ hasText: "The core did not report a Taildrop inbox." })).toBeVisible();
    fixture.publishInbox("empty");
    await expect(page.getByRole("status").filter({ hasText: "No completed files reported." })).toBeVisible();
    await expect(page.getByText(fixture.endpointTag, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);

    fixture.publishInbox("limits");
    const overLimit = page.getByRole("listitem").filter({ hasText: fixture.otherName });
    await expect(overLimit.getByText(`${fixture.overLimitSize} bytes`, { exact: true })).toBeVisible();
    await expect(overLimit.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    expect(fixture.downloads).toEqual([]);

    let downloadEvents = 0;
    page.on("download", () => { downloadEvents++; });
    const short = page.getByRole("listitem").filter({ hasText: fixture.name });
    await short.getByRole("button", { name: "Download", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "The download could not be verified. No file was saved." })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save file", exact: true })).toHaveCount(0);
    expect(downloadEvents).toBe(0);
    expect(fixture.downloads).toEqual([{ endpointTag: fixture.endpointTag, name: fixture.name }]);
    expect(fixture.failed()).toBe(false);
  } finally {
    await closeFixture(fixture);
  }
});

test("cancels the confirmed incoming transfer and waits for its subscribed inbox update", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const fixture = createTaildropFixture(new URL(baseURL).origin);
  try {
    await openTaildrop(page, fixture);
    const receiving = page.getByRole("region", { name: "Receiving files", exact: true });
    const row = receiving.getByRole("listitem").filter({ hasText: fixture.receiving.name });
    const adjacent = receiving.getByRole("listitem").filter({ hasText: fixture.adjacent.name });
    const completed = page.getByRole("listitem").filter({ hasText: fixture.name });
    const cancel = row.getByRole("button", { name: "Cancel receiving", exact: true });
    const dialog = page.getByRole("dialog", { name: "Cancel incoming transfer?", exact: true });
    const dismiss = dialog.getByRole("button", { name: "Cancel", exact: true });
    const confirm = dialog.getByRole("button", { name: "Cancel receiving", exact: true });
    const waiting = receiving.getByRole("status").filter({ hasText: "Waiting for the core to update Receiving files…" });
    const absent = receiving.getByRole("status").filter({ hasText: "The transfer is no longer listed under Receiving files." });

    await expect(row.getByText(fixture.receiving.senderName, { exact: true })).toBeVisible();
    await expect(row.getByText("5 of 500 bytes", { exact: true })).toBeVisible();
    await expect(adjacent.getByText(fixture.adjacent.senderName, { exact: true })).toBeVisible();
    await expect(adjacent.getByText("12 bytes · total size unknown", { exact: true })).toBeVisible();
    await expect(completed).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await cancel.click();
    await expect(dismiss).toBeFocused();
    await expect(dialog.getByText(fixture.receiving.name, { exact: true })).toBeVisible();
    await expect(dialog.getByText(fixture.adjacent.name, { exact: true })).toHaveCount(0);
    await expectPrivateFieldsHidden(page, fixture);
    await dismiss.click();
    await expect(dialog).toBeHidden();
    await expect(cancel).toBeFocused();
    expect(fixture.receivingCancellations).toEqual([]);

    await cancel.click();
    const acknowledgment = page.waitForResponse((response) => response.url().endsWith("/CancelTaildropReceiving"));
    await confirm.click();
    await expect.poll(() => fixture.receivingCancellations).toEqual([
      { endpointTag: fixture.endpointTag, senderID: fixture.receiving.senderID, name: fixture.receiving.name },
    ]);
    await expect(waiting).toBeVisible();
    await expect(row).toBeVisible();

    fixture.acknowledgeReceivingCancellation();
    expect(await (await acknowledgment).finished()).toBeNull();
    await expect(waiting).toBeVisible();
    await expect(absent).toHaveCount(0);
    await expect(row).toBeVisible();
    await expect(cancel).toBeDisabled();
    await expect(adjacent).toBeVisible();
    await expect(completed).toBeVisible();

    fixture.publishInbox("receiving-canceled");
    await expect(row).toHaveCount(0);
    await expect(absent).toBeVisible();
    await expect(adjacent.getByRole("button", { name: "Cancel receiving", exact: true })).toBeEnabled();
    await expect(completed.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
    await expect(page.getByRole("listitem").filter({ hasText: fixture.otherName })).toBeVisible();
    await expectPrivateFieldsHidden(page, fixture);
    expect(fixture.inboxRequests).toEqual([""]);
    expect(fixture.receivingCancellations).toHaveLength(1);
    expect(fixture.deletions).toEqual([]);
    expect(fixture.downloads).toEqual([]);
    expect(fixture.unexpectedTaildropRpcs).toEqual([]);
    expect(fixture.failed()).toBe(false);
  } finally {
    await closeFixture(fixture);
  }
});

test("discards stale incoming confirmations and aborts a cancellation on a rapid route return", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const fixture = createTaildropFixture(new URL(baseURL).origin);
  try {
    await openTaildrop(page, fixture);
    const receiving = page.getByRole("region", { name: "Receiving files", exact: true });
    const row = receiving.getByRole("listitem").filter({ hasText: fixture.receiving.name });
    const cancel = row.getByRole("button", { name: "Cancel receiving", exact: true });
    const dialog = page.getByRole("dialog", { name: "Cancel incoming transfer?", exact: true });
    const confirm = dialog.getByRole("button", { name: "Cancel receiving", exact: true });

    await cancel.click();
    await expect(confirm).toBeEnabled();
    fixture.publishInbox("receiving-replaced");
    await expect(dialog).toBeHidden();
    await expect(receiving.getByRole("status")).toHaveText("The incoming transfer changed. Check Receiving files.");
    await expect(row).toBeVisible();
    expect(fixture.receivingCancellations).toEqual([]);

    await cancel.click();
    await confirm.click();
    await expect.poll(() => fixture.receivingCancellations).toEqual([
      { endpointTag: fixture.endpointTag, senderID: fixture.replacementSenderID, name: fixture.receiving.name },
    ]);
    const status = receiving.getByRole("status");
    await expect(status).toHaveText("Waiting for the core to update Receiving files…");
    expect(fixture.abandonedReceivingCancellations()).toBe(0);
    await page.evaluate(() => {
      location.hash = "#/settings";
      location.hash = "#/settings/taildrop";
    });
    await expect.poll(fixture.abandonedReceivingCancellations, { timeout: 3000 }).toBe(1);
    await expect(status).toHaveText("");
    await expect(page.getByRole("heading", { name: "Taildrop inbox", exact: true, level: 1 })).toBeFocused();
    await expect(cancel).toBeEnabled();
    await expect(receiving.getByText(fixture.adjacent.name, { exact: true })).toBeVisible();
    expect(fixture.inboxRequests).toEqual([""]);
    expect(fixture.inboxCanceled()).toBe(false);
    expect(fixture.receivingCancellations).toHaveLength(1);
    expect(fixture.unexpectedTaildropRpcs).toEqual([]);
    expect(fixture.failed()).toBe(false);
  } finally {
    await closeFixture(fixture);
  }
});

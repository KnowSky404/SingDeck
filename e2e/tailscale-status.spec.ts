import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import {
  ConnectionEventsSchema,
  ServiceStatus_Type,
  ServiceStatusSchema,
  StartedAtSchema,
  TailscaleStatusUpdateSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

test.use({ trace: "off" });

function frame(payload: Uint8Array, flag = 0) {
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

test("projects safe Tailscale status, confirms Taildrop read state, and cancels the active detail stream", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const origin = new URL(baseURL).origin;
  const token = randomBytes(24).toString("hex");
  const privateMarker = "synthetic-tailnet-private";
  const empty = frame(new Uint8Array());
  const trailer = frame(Buffer.from("grpc-status: 0\r\n"), 0x80);
  const unsupported = frame(Buffer.from("grpc-status: 12\r\n"), 0x80);
  const streams = new Map([
    ["SubscribeServiceStatus", frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED })))],
    ["SubscribeStatus", empty],
    ["SubscribeGroups", empty],
    ["SubscribeLog", empty],
    ["SubscribeConnections", frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true })))],
  ]);
  const tailscaleStatus = (unreadFileCount: number) => frame(toBinary(TailscaleStatusUpdateSchema, create(TailscaleStatusUpdateSchema, {
    endpoints: [
      {
        endpointTag: "fixture-tailscale",
        backendState: "NeedsLogin",
        stateText: `${privateMarker}-state-text`,
        authURL: `https://${privateMarker}.invalid/login`,
        networkName: `${privateMarker}-network`,
        self: { hostName: `${privateMarker}-self` },
        userGroups: [{ loginName: `${privateMarker}-user`, peers: [{ hostName: `${privateMarker}-peer` }] }],
        certDomains: [`${privateMarker}.invalid`],
      },
      { endpointTag: `fixture ${token}`, backendState: `${privateMarker}-unknown-state` },
      { endpointTag: "fixture-files", backendState: "Running", canShareFiles: true, unreadFileCount },
    ],
  })));
  const unary = new Map([
    ["GetVersion", frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 })))],
    ["GetStartedAt", frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1_700_000_000_000n })))],
    ["GetDefaultLogLevel", empty],
    ["GetDeprecatedWarnings", empty],
  ]);

  let subscriptions = 0;
  let canceled = 0;
  let tailscaleSubscription: ServerResponse | undefined;
  let markRequests = 0;
  let markCanceled = 0;
  let markReadResponse: ServerResponse | undefined;
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Grpc-Web, X-User-Agent, Grpc-Timeout");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end();

    response.writeHead(200, { "Content-Type": "application/grpc-web+proto" });
    const prefix = "/daemon.StartedService/";
    const method = request.url?.startsWith(prefix) ? request.url.slice(prefix.length) : "";
    if (method === "SubscribeTailscaleStatus") {
      subscriptions++;
      if (subscriptions === 3) return response.end(unsupported);
      response.once("close", () => { canceled++; });
      tailscaleSubscription = response;
      response.write(subscriptions === 2 ? empty : tailscaleStatus(2));
      return;
    }
    if (method === "MarkTaildropInboxRead") {
      markRequests++;
      response.once("close", () => { if (!response.writableEnded) markCanceled++; });
      markReadResponse = response;
      return;
    }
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
    response.end(message ? Buffer.concat([message, trailer]) : unsupported);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The fixture port is unavailable.");
    await page.goto("/#/settings");
    await page.getByRole("textbox", { name: "API endpoint", exact: true }).fill(`http://127.0.0.1:${address.port}`);
    await page.getByLabel("Bearer token", { exact: true }).fill(token);
    await page.getByRole("button", { name: "Connect", exact: true }).click();

    const settings = page.getByRole("heading", { name: "Settings", level: 1 });
    const entry = page.getByRole("link", { name: "Tailscale endpoint status", exact: true });
    const services = page.getByText("Native services", { exact: true });
    await expect(entry).toBeVisible();
    await expect(settings).toHaveClass("sr-only");
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await expect(entry).not.toBeFocused();
    await expect(services).not.toBeFocused();
    expect(subscriptions).toBe(0);
    await entry.press("Enter");

    const heading = page.getByRole("heading", { name: "Tailscale endpoint status", level: 1 });
    await expect(heading).toBeFocused();
    await expect(page.getByRole("heading", { name: "Tailscale endpoints", exact: true, level: 2 })).toBeVisible();
    await expect(page).toHaveURL(/#\/settings\/tailscale$/);
    const endpoint = page.getByRole("listitem").filter({ hasText: "fixture-tailscale" });
    await expect(endpoint.getByText("Login required", { exact: true })).toBeVisible();
    const redacted = page.getByRole("listitem").filter({ hasText: "[redacted]" });
    await expect(redacted.getByText("Unknown", { exact: true })).toBeVisible();
    expect(await page.evaluate(([marker, secret]) => {
      const publicState = [document.body.innerHTML, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
      return publicState.some((text) => text.includes(marker) || text.includes(secret));
    }, [privateMarker, token])).toBe(false);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(subscriptions).toBe(1);

    const inbox = page.getByRole("listitem").filter({ hasText: "fixture-files" });
    const count = inbox.locator("dl > div").filter({ hasText: "Unread Taildrop files" }).locator("dd");
    const markRead = inbox.getByRole("button", { name: "Mark inbox read", exact: true });
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?" });
    const confirm = dialog.getByRole("button", { name: "Mark inbox read", exact: true });
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    await expect(count).toHaveText("2");
    await expect(endpoint.getByText("Unread Taildrop files", { exact: true })).toHaveCount(0);
    await markRead.press("Enter");
    await expect(cancel).toBeFocused();
    await expect(dialog).toContainText("This clears the unread state for this endpoint across dashboards. Files stay in the inbox.");
    await expect(dialog).toContainText("fixture-files");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await cancel.press("Enter");
    await expect(markRead).toBeFocused();
    expect(markRequests).toBe(0);

    await markRead.press("Enter");
    await expect(confirm).toBeEnabled();
    tailscaleSubscription?.write(tailscaleStatus(3));
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("The inbox status changed. Review the current unread count.", { exact: true })).toBeVisible();
    await expect(count).toHaveText("3");
    expect(markRequests).toBe(0);

    await markRead.click();
    await confirm.click();
    await expect.poll(() => markRequests).toBe(1);
    const waiting = page.getByRole("status").filter({ hasText: "Waiting for the core to confirm unread status…" });
    await expect(waiting).toBeVisible();
    await expect(markRead).toBeDisabled();
    await expect(count).toHaveText("3");
    const acknowledgment = page.waitForResponse((response) => response.url().endsWith("/MarkTaildropInboxRead"));
    markReadResponse?.end(Buffer.concat([empty, trailer]));
    await (await acknowledgment).finished();
    await expect(count).toHaveText("3");
    await expect(waiting).toBeVisible();

    tailscaleSubscription?.write(tailscaleStatus(0));
    await expect(count).toHaveText("0");
    await expect(markRead).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Taildrop inbox marked as read." })).toBeVisible();
    await expect(heading).toBeFocused();
    expect(markRequests).toBe(1);

    tailscaleSubscription?.write(tailscaleStatus(2));
    await expect(count).toHaveText("2");
    await markRead.click();
    await confirm.click();
    await expect.poll(() => markRequests).toBe(2);
    await page.evaluate(() => {
      location.hash = "#/settings";
      location.hash = "#/settings/tailscale";
    });
    await expect.poll(() => markCanceled, { timeout: 2000 }).toBe(1);
    await expect(markRead).toBeEnabled();
    await expect(waiting).toHaveCount(0);
    expect(subscriptions).toBe(1);
    tailscaleSubscription?.write(tailscaleStatus(0));
    await expect(count).toHaveText("0");
    await expect(heading).toBeFocused();

    const back = page.getByRole("link", { name: "Back to Settings", exact: true });
    await page.keyboard.press("Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport({ ratio: 1 });
    await expect(settings).toHaveClass("sr-only");
    await expect.poll(() => canceled).toBe(1);
    expect(subscriptions).toBe(1);

    await entry.press("Enter");
    await expect(page.getByText("No Tailscale endpoints reported.", { exact: true })).toBeVisible();
    await expect(endpoint).toHaveCount(0);
    await expect(heading).toBeFocused();
    expect(subscriptions).toBe(2);
    await page.keyboard.press("Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(entry).toBeFocused();
    await expect.poll(() => canceled).toBe(2);

    await entry.press("Enter");
    await expect(page.getByText("Tailscale status is unavailable on this instance.", { exact: true })).toBeVisible();
    await expect(heading).toBeFocused();
    expect(subscriptions).toBe(3);

    await page.keyboard.press("Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(entry).toHaveCount(0);
    await expect(services).toBeFocused();
    await expect(services).toBeInViewport({ ratio: 1 });
    await expect(settings).toHaveClass("sr-only");
  } finally {
    await new Promise<void>((closed) => {
      server.close(() => closed());
      server.closeAllConnections();
    });
  }
});

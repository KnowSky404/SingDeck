import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { expect, test, type Page } from "@playwright/test";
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

type StatusUpdate = MessageInitShape<typeof TailscaleStatusUpdateSchema>;

function createTopologyFixture(origin: string, token: string, initial: StatusUpdate) {
  const empty = frame(new Uint8Array());
  const trailer = frame(Buffer.from("grpc-status: 0\r\n"), 0x80);
  const unsupported = frame(Buffer.from("grpc-status: 12\r\n"), 0x80);
  const statusFrame = (update: StatusUpdate) =>
    frame(toBinary(TailscaleStatusUpdateSchema, create(TailscaleStatusUpdateSchema, update)));
  const streams = new Map([
    ["SubscribeServiceStatus", frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED })))],
    ["SubscribeStatus", empty],
    ["SubscribeGroups", empty],
    ["SubscribeLog", empty],
    ["SubscribeConnections", frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true })))],
  ]);
  const unary = new Map([
    ["GetVersion", frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 })))],
    ["GetStartedAt", frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1_700_000_000_000n })))],
    ["GetDefaultLogLevel", empty],
    ["GetDeprecatedWarnings", empty],
  ]);

  let subscriptions = 0;
  let canceled = 0;
  let activeStatus: ServerResponse | undefined;
  const unexpectedMethods: string[] = [];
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
      activeStatus = response;
      response.once("close", () => {
        if (activeStatus === response) activeStatus = undefined;
        canceled++;
      });
      response.write(statusFrame(initial));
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
    if (!message && method !== "GetClashModeStatus") unexpectedMethods.push(method);
    response.end(message ? Buffer.concat([message, trailer]) : unsupported);
  });
  return {
    server, token, unexpectedMethods,
    subscriptions: () => subscriptions,
    canceled: () => canceled,
    publish(update: StatusUpdate) {
      if (!activeStatus) throw new Error("Expected a live Tailscale subscription.");
      activeStatus.write(statusFrame(update));
    },
    close: () => new Promise<void>((closed) => {
      server.close(() => closed());
      server.closeAllConnections();
    }),
  };
}

async function openSettings(page: Page, fixture: ReturnType<typeof createTopologyFixture>) {
  const { server, token } = fixture;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fixture port is unavailable.");
  await page.goto("/#/settings");
  await page.getByRole("textbox", { name: "API endpoint", exact: true }).fill(`http://127.0.0.1:${address.port}`);
  await page.getByLabel("Bearer token", { exact: true }).fill(token);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}

async function expectPrivateFieldsHidden(page: Page, markers: string[]) {
  expect(await page.evaluate((values) => {
    const publicState = [document.body.innerHTML, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
    return publicState.some((text) => values.some((value) => text.includes(value)));
  }, markers)).toBe(false);
}

test("shows read-only Tailscale topology from the current subscription without private metadata", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const privateMarker = "synthetic-tailnet-private";
  const selfAddress = "192.0.2.10";
  const peerAddress = "2001:db8::11";
  const studioID = `${privateMarker}-studio-id`;
  const compatibilityAlias = `ſ${studioID.slice(1)}`;
  const portableID = `${privateMarker}-portable-id`;
  const endpointTag = "fixture-topology";
  const self = {
    hostName: "desk-node", dnsName: `desk-node.${privateMarker}.invalid`,
    online: true, stableID: `${privateMarker}-desk-id`, tailscaleIPs: [selfAddress],
  };
  const studio = {
    hostName: "studio-node", dnsName: `studio-node.${privateMarker}.invalid`,
    online: true, stableID: studioID, tailscaleIPs: [peerAddress], sshHostKeys: [`${privateMarker}-host-key`],
  };
  const portable = {
    hostName: "portable-node", stableID: portableID, online: false,
  };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, {
    endpoints: [{
      endpointTag, backendState: "Running",
      stateText: `${privateMarker}-state`, networkName: `${privateMarker}-network`,
      authURL: `https://${privateMarker}.invalid/login`, magicDNSSuffix: `${privateMarker}.invalid`,
      certDomains: [`${privateMarker}.invalid`], self,
      userGroups: [
        { userID: 61n, loginName: `${privateMarker}-login`, displayName: `${privateMarker}-display`, peers: [studio] },
        { userID: 62n, profilePicURL: `https://${privateMarker}.invalid/avatar`, peers: [portable] },
      ],
      exitNode: { stableID: studioID, hostName: studio.hostName, tailscaleIPs: [peerAddress], online: true },
    }],
  });
  const privateValues = [privateMarker, token, selfAddress, peerAddress, compatibilityAlias];
  try {
    await openSettings(page, fixture);
    const entry = page.getByRole("link", { name: "Tailscale endpoint status", exact: true });
    await expect(entry).toBeVisible();
    expect(fixture.subscriptions()).toBe(0);
    await entry.press("Enter");

    await expect(page.getByText("This device", { exact: true })).toBeVisible();
    await expect(page.getByText(self.hostName, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Peer group 1", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Peer group 2", exact: true })).toBeVisible();
    const studioLabel = page.getByText(studio.hostName, { exact: true });
    const portableLabel = page.getByText(portable.hostName, { exact: true });
    await expect(studioLabel.first()).toBeVisible();
    await expect(portableLabel).toBeVisible();
    await expect(page.getByText("Online", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Offline", { exact: true })).toBeVisible();
    await expect(page.getByText("Exit node", { exact: true })).toBeVisible();
    await expect(studioLabel).toHaveCount(2);
    await expectPrivateFieldsHidden(page, privateValues);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const filter = page.getByLabel("Filter peers", { exact: true });
    await filter.fill("offline");
    await expect(portableLabel).toBeVisible();
    await expect(studioLabel).toHaveCount(1);
    await filter.fill(studioID);
    await expect(portableLabel).toHaveCount(0);
    await expect(studioLabel).toHaveCount(1);
    await filter.clear();
    await expect(studioLabel).toHaveCount(2);

    fixture.publish({ endpoints: [{
      endpointTag, backendState: "Running", self,
      userGroups: [{ userID: 62n, peers: [
        portable,
        { hostName: studioID, stableID: "replacement-node-id", online: true },
        { hostName: compatibilityAlias, stableID: "replacement-alias-id", online: false },
      ] }],
      exitNode: { stableID: `${privateMarker}-unresolved-exit`, online: true },
    }] });
    await expect(page.getByText("Exit node selected", { exact: true })).toBeVisible();
    await expect(studioLabel).toHaveCount(0);
    await expect(portableLabel).toBeVisible();
    await expect(page.getByText("Peer 2", { exact: true })).toBeVisible();
    await expect(page.getByText("Peer 3", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Peer group 2", exact: true })).toHaveCount(0);
    await expectPrivateFieldsHidden(page, privateValues);

    fixture.publish({ endpoints: [{ endpointTag, backendState: "NeedsLogin", self, userGroups: [{ peers: [studio, portable] }] }] });
    await expect(page.getByText("Login required", { exact: true })).toBeVisible();
    await expect(page.getByText("This device", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Exit node selected", { exact: true })).toHaveCount(0);
    await expect(portableLabel).toHaveCount(0);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.canceled()).toBe(0);

    await page.getByRole("link", { name: "Back to Settings", exact: true }).click();
    await expect(entry).toBeFocused();
    await expect.poll(fixture.canceled).toBe(1);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

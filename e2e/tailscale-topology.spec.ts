import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { expect, test, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import {
  ConnectionEventsSchema,
  MarkTaildropInboxReadRequestSchema,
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

function createTopologyFixture(origin: string, token: string, initial: StatusUpdate, holdMarks = false) {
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
  const marks: { endpointTag: string; canceled: boolean; acknowledge: () => void }[] = [];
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
    if (method === "MarkTaildropInboxRead" && holdMarks) {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      request.once("end", () => {
        const { endpointTag } = fromBinary(MarkTaildropInboxReadRequestSchema, Buffer.concat(chunks).subarray(5));
        const mark = {
          endpointTag, canceled: false,
          acknowledge: () => response.end(Buffer.concat([empty, trailer])),
        };
        response.once("close", () => { mark.canceled = !response.writableEnded; });
        marks.push(mark);
      });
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
    server, token, unexpectedMethods, marks,
    subscriptions: () => subscriptions,
    canceled: () => canceled,
    publish(update: StatusUpdate) {
      if (!activeStatus) throw new Error("Expected a live Tailscale subscription.");
      const encoded = statusFrame(update);
      activeStatus.write(encoded);
      return encoded.readUInt32BE(1);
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

async function dispatchMarkFromEnglish(page: Page, endpointTag: string) {
  const heading = page.getByRole("heading", { name: endpointTag, exact: true });
  await heading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
  await expect(dialog.getByText(endpointTag, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Mark inbox read", exact: true }).click();
}

async function switchTopologyToChinese(page: Page) {
  await page.getByRole("button", { name: "Display settings", exact: true }).click();
  await page.getByRole("radio", { name: "简体中文", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page).toHaveURL(/#\/settings\/tailscale$/);
}

test("shows read-only Tailscale topology from the current subscription without private metadata", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const privateMarker = "synthetic-tailnet-private";
  const selfAddress = "192.0.2.10";
  const peerAddress = "fd7a:115c:a1e0::22";
  const expandedAddressAlias = "node-fd7a-115c-a1e0-0-0-0-0-22";
  const compactAddressAliases = ["fd7a-115c-a1e0--22", "fd7a-115c-a1e0-0022"];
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
  const privateValues = [
    privateMarker, token, selfAddress, peerAddress, compatibilityAlias, expandedAddressAlias, ...compactAddressAliases,
  ];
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
      endpointTag: `endpoint-${studioID}`, backendState: "Running", self: { ...self, stableID: portableID },
      userGroups: [{ userID: 62n, peers: [
        portable,
        { hostName: studioID, stableID: "replacement-node-id", online: true },
        { hostName: compatibilityAlias, stableID: "replacement-alias-id", online: false },
        { hostName: expandedAddressAlias, stableID: "replacement-address-id", online: false },
        ...compactAddressAliases.map((hostName) => ({ hostName, online: true })),
      ] }],
      exitNode: { stableID: portableID, online: true },
    }, ...compactAddressAliases.map((endpointTag) => ({
      endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
    }))] });
    await expect(page.getByText("Exit node selected", { exact: true })).toBeVisible();
    await expect(page.getByText("Running", { exact: true })).toHaveCount(3);
    await expect(page.getByRole("heading", { name: endpointTag, exact: true })).toHaveCount(0);
    await expect(studioLabel).toHaveCount(0);
    await expect(portableLabel).toHaveCount(1);
    await expect(page.getByText("Peer 2", { exact: true })).toBeVisible();
    await expect(page.getByText("Peer 3", { exact: true })).toBeVisible();
    await expect(page.getByText("Peer 4", { exact: true })).toBeVisible();
    await expect(page.getByText("Peer 5", { exact: true })).toBeVisible();
    await expect(page.getByText("Peer 6", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toHaveCount(3);
    await expect(page.getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(0);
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

test("revokes mark-read and hides IPv6 aliases embedded in labels after observing the address", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const address = "fd7a:115c:a1e0::22";
  const aliases = ["edgefd7a-115c-a1e0-0022device", "edgefd7a-115c-a1e0--22device"];
  const invisibleAliases = ["edgefd7a-115c-a1\uFE0Fe0-0022device", "edgefd7a-115c-a1\u034Fe0--22device"];
  const nearMatch = "edgefd7a-115c-a1e1-0022device";
  const sourceName = "address-source";
  const peers = [...aliases, nearMatch].map((hostName) => ({ hostName, online: true }));
  const topology = { endpointTag: "fixture-embedded", backendState: "Running", userGroups: [{ peers }] };
  const fileEndpoint = (endpointTag: string) => ({
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  });
  const fileEndpoints = [...aliases, nearMatch].map(fileEndpoint);
  const retainedEndpoints = [...fileEndpoints, ...invisibleAliases.map(fileEndpoint)];
  const initial = { endpoints: [topology, ...fileEndpoints] };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, initial);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");

    const group = page.getByRole("heading", { name: "Peer group 1", exact: true }).locator("..");
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    const firstAliasHeading = page.getByRole("heading", { name: aliases[0], exact: true });
    const nearHeading = page.getByRole("heading", { name: nearMatch, exact: true });
    const source = page.getByText(sourceName, { exact: true });
    for (const alias of aliases) {
      await expect(group.getByText(alias, { exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: alias, exact: true })).toBeVisible();
    }
    await expect(mark).toHaveCount(3);
    await firstAliasHeading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true }).click();
    await expect(dialog.getByText(aliases[0], { exact: true })).toBeVisible();

    fixture.publish({ endpoints: [{ ...topology, userGroups: [{ peers: [...peers, {
      hostName: sourceName, online: true, tailscaleIPs: [address],
    }] }] }, ...retainedEndpoints] });
    await expect(source).toBeVisible();
    await expect(dialog).toBeHidden();
    const redacted = page.getByRole("heading", { name: "[redacted]", exact: true });
    await expect(redacted).toHaveCount(4);
    await expect(group.getByText("Peer 1", { exact: true })).toBeVisible();
    await expect(group.getByText("Peer 2", { exact: true })).toBeVisible();
    await expect(group.getByText(nearMatch, { exact: true })).toBeVisible();
    await expect(nearHeading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    await expect(mark).toHaveCount(1);
    await expectPrivateFieldsHidden(page, [token, address, ...aliases, ...invisibleAliases]);

    fixture.publish({ endpoints: [topology, ...retainedEndpoints] });
    await expect(source).toHaveCount(0);
    await expect(redacted).toHaveCount(4);
    await expect(group.getByText("Peer 1", { exact: true })).toBeVisible();
    await expect(group.getByText("Peer 2", { exact: true })).toBeVisible();
    await expect(mark).toHaveCount(1);
    await expectPrivateFieldsHidden(page, [token, address, ...aliases, ...invisibleAliases]);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("masks attached IPv4 aliases and revokes their held mark-read target", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const address = "192.0.2.27";
  const dotted = "edge192.0.2.27device";
  const padded = "edge192-000-002-027device";
  const nearMatch = "edge192-000-003-027device";
  const peers = [padded, nearMatch].map((hostName) => ({ hostName, online: true }));
  const topology = { endpointTag: "fixture-addresses", backendState: "Running", userGroups: [{ peers }] };
  const fileEndpoints = [dotted, padded, nearMatch].map((endpointTag) => ({
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  }));
  const initial = { endpoints: [topology, ...fileEndpoints] };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, initial);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");

    const group = page.getByRole("heading", { name: "Peer group 1", exact: true }).locator("..");
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    const nearHeading = page.getByRole("heading", { name: nearMatch, exact: true });
    const source = page.getByText("address-source", { exact: true });
    const redacted = page.getByRole("heading", { name: "[redacted]", exact: true });
    await expect(group.getByText(padded, { exact: true })).toBeVisible();
    await expect(mark).toHaveCount(3);
    await page.getByRole("heading", { name: dotted, exact: true }).locator("..").getByRole("button", {
      name: "Mark inbox read", exact: true,
    }).click();
    await expect(dialog.getByText(dotted, { exact: true })).toBeVisible();

    fixture.publish({ endpoints: [{ ...topology, userGroups: [{ peers: [...peers, {
      hostName: "address-source", online: true, tailscaleIPs: [address],
    }] }] }, ...fileEndpoints] });
    await expect(source).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(redacted).toHaveCount(2);
    await expect(group.getByText("Peer 1", { exact: true })).toBeVisible();
    await expect(group.getByText(nearMatch, { exact: true })).toBeVisible();
    await expect(nearHeading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    await expect(mark).toHaveCount(1);
    await expectPrivateFieldsHidden(page, [token, address, dotted, padded]);

    fixture.publish(initial);
    await expect(source).toHaveCount(0);
    await expect(redacted).toHaveCount(2);
    await expect(group.getByText("Peer 1", { exact: true })).toBeVisible();
    await expect(mark).toHaveCount(1);
    await expectPrivateFieldsHidden(page, [token, address, dotted, padded]);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("revokes a held mark-read target when an invisible tag creates a visible duplicate", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const plainTag = "shared-target";
  const invisibleTag = "shared-tar\u034Fget";
  const separateTag = "separate-target";
  const endpoint = (endpointTag: string) => ({
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  });
  const initial = { endpoints: [endpoint(plainTag), endpoint(separateTag)] };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, initial);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");

    const plain = page.getByRole("heading", { name: plainTag, exact: true });
    const separate = page.getByRole("heading", { name: separateTag, exact: true });
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    await expect(mark).toHaveCount(2);
    await plain.locator("..").getByRole("button", { name: "Mark inbox read", exact: true }).click();
    await expect(dialog.getByText(plainTag, { exact: true })).toBeVisible();

    fixture.publish({ endpoints: [...initial.endpoints, endpoint(invisibleTag)] });
    await expect(dialog).toBeHidden();
    await expect(plain).toHaveCount(2);
    await expect(plain.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(0);
    await expect(separate.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    await expect(mark).toHaveCount(1);
    await expectPrivateFieldsHidden(page, [token, invisibleTag]);

    fixture.publish(initial);
    await expect(plain).toHaveCount(1);
    await expect(mark).toHaveCount(2);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("revokes a held mark-read target when a status-only row shares its fallback heading", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const fallback = "Unnamed endpoint";
  const unique = "separate-reading-target";
  const endpoint = (endpointTag: string) => ({
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  });
  const initial = { endpoints: [endpoint(fallback), endpoint(unique)] };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, initial);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");

    const duplicate = page.getByRole("heading", { name: fallback, exact: true });
    const separate = page.getByRole("heading", { name: unique, exact: true });
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    await expect(duplicate).toHaveCount(1);
    await expect(mark).toHaveCount(2);
    await duplicate.locator("..").getByRole("button", { name: "Mark inbox read", exact: true }).click();
    await expect(dialog.getByText(fallback, { exact: true })).toBeVisible();

    fixture.publish({ endpoints: [...initial.endpoints, { endpointTag: "\uFE0F", backendState: "NeedsLogin" }] });
    await expect(page.getByText("Login required", { exact: true })).toBeVisible();
    await expect(dialog).toBeHidden();
    await expect(duplicate).toHaveCount(2);
    await expect(duplicate.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(0);
    await expect(separate.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    await expect(mark).toHaveCount(1);

    fixture.publish(initial);
    await expect(duplicate).toHaveCount(1);
    await expect(duplicate.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    await expect(mark).toHaveCount(2);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("aborts a dispatched mark-read when changing locale makes its heading ambiguous", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const owner = { endpointTag: "未命名端点", backendState: "Running", canShareFiles: true, unreadFileCount: 2 };
  const unnamed = { endpointTag: "", backendState: "NeedsLogin" };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, { endpoints: [owner, unnamed] }, true);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await expect(page.getByRole("heading", { name: "Unnamed endpoint", exact: true })).toBeVisible();
    await dispatchMarkFromEnglish(page, owner.endpointTag);
    await expect.poll(() => fixture.marks.map(({ endpointTag }) => endpointTag)).toEqual([owner.endpointTag]);
    await expect(page.getByText("Waiting for the core to confirm unread status…", { exact: true })).toBeVisible();

    await switchTopologyToChinese(page);
    await expect(page.getByRole("heading", { name: owner.endpointTag, exact: true })).toHaveCount(2);
    await expect(page.getByText("需要登录", { exact: true })).toBeVisible();
    await expect.poll(() => fixture.marks[0].canceled, { timeout: 2_000 }).toBe(true);
    await expect(page.getByText("正在等待核心确认未读状态…", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "将收件箱标为已读", exact: true })).toHaveCount(0);

    fixture.publish({ endpoints: [{ ...owner, unreadFileCount: 0 }, unnamed] });
    const unread = page.getByText("未读 Taildrop 文件", { exact: true }).locator("..").locator("dd");
    await expect(unread).toHaveText("0");
    await expect(page.getByText("Taildrop 收件箱已标为已读。", { exact: true })).toHaveCount(0);
    expect(fixture.marks).toHaveLength(1);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.canceled()).toBe(0);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("keeps a dispatched mark-read through a unique locale switch and subscribed zero before acknowledgment", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const owner = { endpointTag: "Unnamed endpoint", backendState: "Running", canShareFiles: true, unreadFileCount: 2 };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, { endpoints: [owner] }, true);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await dispatchMarkFromEnglish(page, owner.endpointTag);
    await expect.poll(() => fixture.marks.map(({ endpointTag }) => endpointTag)).toEqual([owner.endpointTag]);
    await expect(page.getByText("Waiting for the core to confirm unread status…", { exact: true })).toBeVisible();

    await switchTopologyToChinese(page);
    fixture.publish({ endpoints: [{ ...owner, unreadFileCount: 0 }, { endpointTag: "", backendState: "NeedsLogin" }] });
    await expect(page.getByRole("heading", { name: owner.endpointTag, exact: true })).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "未命名端点", exact: true })).toHaveCount(1);
    const unread = page.getByText("未读 Taildrop 文件", { exact: true }).locator("..").locator("dd");
    await expect(unread).toHaveText("0");
    await expect(page.getByRole("button", { name: "将收件箱标为已读", exact: true })).toHaveCount(0);
    await expect(page.getByText("正在等待核心确认未读状态…", { exact: true })).toBeVisible();
    expect(fixture.marks[0].canceled).toBe(false);
    await expect(page.getByText("Taildrop 收件箱已标为已读。", { exact: true })).toHaveCount(0);

    fixture.marks[0].acknowledge();
    await expect(page.getByText("Taildrop 收件箱已标为已读。", { exact: true })).toBeVisible();
    expect(fixture.marks).toHaveLength(1);
    expect(fixture.marks[0].canceled).toBe(false);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("redacts display aliases of the effective Bearer without losing a safe mark-read target", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const left = randomBytes(12).toString("hex");
  const right = randomBytes(12).toString("hex");
  const token = `${left}\u00A0  ${right}`;
  const safeTag = "unrelated  fleet";
  const safeEncodedTag = encodeURIComponent("unrelated-%2\u034F0depot");
  const nestedAlias = (escape: string) => encodeURIComponent(`node-${left}${escape}${right}-wrapped`);
  const aliases = [
    `node-${token}-raw`,
    `node-${left} ${right}-folded`,
    `node-${left}\u00A0${right}-nbsp`,
    `node-${left}%20${right}-encoded`,
    `node-${left}%2520${right}-nested`,
    nestedAlias("%\u034F20"),
    nestedAlias("%2\u034F0"),
    nestedAlias("%2\u001B[31m0"),
  ];
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, {
    endpoints: [...aliases, safeTag, safeEncodedTag].map((endpointTag) => ({
      endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
    })),
  });
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await expect(page.getByText("Running", { exact: true })).toHaveCount(aliases.length + 2);
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toHaveCount(aliases.length);
    await expectPrivateFieldsHidden(page, [left, right]);
    const safeHeading = page.getByRole("heading", { name: "unrelated fleet", exact: true });
    expect(await safeHeading.textContent()).toBe(safeTag);
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    await expect(mark).toHaveCount(2);
    await expect(safeHeading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    const safeEncodedHeading = page.getByRole("heading", { name: safeEncodedTag, exact: true });
    await expect(safeEncodedHeading).toHaveText(safeEncodedTag);
    await expect(safeEncodedHeading.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toBeEnabled();
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("redacts a retained identity at the final decoded layer without losing a safe mark-read target", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const stableID = "syntheticretainednodeidentity";
  const twiceEncoded = (value: string) => encodeURIComponent(encodeURIComponent(value));
  const aliasTag = twiceEncoded(`branch-${stableID.slice(0, 14)}\u001B[31m${stableID.slice(14)}\u001B[0m depot`);
  const safeTag = twiceEncoded("branch-public\u001B[31mregistry\u001B[0m depot");
  const initial = { endpointTag: "identity-observer", backendState: "Running", self: { stableID } };
  const safe = { endpointTag: safeTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2 };
  const alias = { ...safe, endpointTag: aliasTag };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, { endpoints: [initial] }, true);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    const initialHeading = page.getByRole("heading", { name: initial.endpointTag, exact: true });
    await expect(initialHeading).toBeVisible();

    fixture.publish({ endpoints: [alias, safe] });
    await expect(initialHeading).toHaveCount(0);
    await expect(page.getByText("Running", { exact: true })).toHaveCount(2);
    const redacted = page.getByRole("heading", { name: "[redacted]", exact: true });
    await expect(redacted).toBeVisible();
    await expect(redacted.locator("..").getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(0);
    await expectPrivateFieldsHidden(page, [stableID, aliasTag]);

    await expect(page.getByRole("heading", { name: safeTag, exact: true })).toHaveText(safeTag);
    await expect(page.getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(1);
    expect(fixture.marks).toHaveLength(0);
    await dispatchMarkFromEnglish(page, safeTag);
    await expect.poll(() => fixture.marks.map(({ endpointTag }) => endpointTag)).toEqual([safeTag]);
    fixture.marks[0].acknowledge();
    fixture.publish({ endpoints: [alias, { ...safe, unreadFileCount: 0 }] });
    await expect(page.getByText("Taildrop inbox marked as read.", { exact: true })).toBeVisible();
    expect(fixture.marks).toHaveLength(1);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("redacts an observed Unicode identity and cancels its pending mark-read", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const name = "研发组";
  const safe = { endpointTag: "普通节点", backendState: "Running", canShareFiles: true, unreadFileCount: 2 };
  const alias = { ...safe, endpointTag: `东区${name}终端` };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, { endpoints: [alias, safe] }, true);
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await dispatchMarkFromEnglish(page, alias.endpointTag);
    await expect.poll(() => fixture.marks.map(({ endpointTag }) => endpointTag)).toEqual([alias.endpointTag]);

    fixture.publish({ endpoints: [{ ...alias, networkName: name }, safe] });
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toBeVisible();
    await expect.poll(() => fixture.marks[0].canceled).toBe(true);
    await expectPrivateFieldsHidden(page, [name, token]);

    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    await expect(mark).toHaveCount(1);
    await dispatchMarkFromEnglish(page, safe.endpointTag);
    await expect.poll(() => fixture.marks.map(({ endpointTag }) => endpointTag))
      .toEqual([alias.endpointTag, safe.endpointTag]);
    fixture.marks[1].acknowledge();
    fixture.publish({ endpoints: [alias, { ...safe, unreadFileCount: 0 }] });
    await expect(page.getByText("Taildrop inbox marked as read.", { exact: true })).toBeVisible();
    await expectPrivateFieldsHidden(page, [name, token]);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("keeps the safe mark-read target alongside an official Tailscale login prompt", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const privatePath = "synthetic-native-login-path";
  const running = { endpointTag: "tailscale", backendState: "Running", canShareFiles: true, unreadFileCount: 3 };
  const login = {
    endpointTag: "waiting-node", backendState: "NeedsLogin", authURL: `https://login.tailscale.com/a/${privatePath}`,
  };
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, {
    endpoints: [running, login, { ...running, endpointTag: privatePath }],
  });
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await expect(page.getByText("Login required", { exact: true })).toBeVisible();
    const heading = page.getByRole("heading", { name: running.endpointTag, exact: true });
    await expect(heading).toBeVisible();
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toHaveCount(1);
    const mark = page.getByRole("button", { name: "Mark inbox read", exact: true });
    await expect(mark).toHaveCount(1);
    await expect(heading.locator("..").getByText("3", { exact: true })).toBeVisible();
    await expectPrivateFieldsHidden(page, [token, privatePath, login.authURL]);

    await mark.click();
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    await expect(dialog.getByText(running.endpointTag, { exact: true })).toBeVisible();
    fixture.publish({ endpoints: [running, { ...login, authURL: `${login.authURL}?state=${running.endpointTag}` }] });
    await expect(dialog).toBeHidden();
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toHaveCount(1);
    await expect(page.getByText("Running", { exact: true })).toBeVisible();
    await expect(mark).toHaveCount(0);
    await expectPrivateFieldsHidden(page, [token, privatePath]);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("keeps endpoint status on a large valid snapshot and explains an oversized response", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const token = randomBytes(24).toString("hex");
  const initialTag = "initial-fleet";
  const largeTag = "reported-fleet";
  const fixture = createTopologyFixture(new URL(baseURL).origin, token, {
    endpoints: [{ endpointTag: initialTag, backendState: "NeedsLogin" }],
  });
  const peers = Array.from({ length: 1500 }, (_, index) => {
    const hostName = `test-workstation-${String(index).padStart(4, "0")}`;
    return {
      hostName,
      dnsName: `${hostName}.isolated-topology-fixture-scope.example-fixture-tailnet.test`,
      os: "linux",
      tailscaleIPs: [`100.64.${Math.floor(index / 250)}.${index % 250 + 1}`, `2001:db8::${(index + 1).toString(16)}`],
      online: index % 2 === 0,
      active: true,
      rxBytes: 65_536n + BigInt(index),
      txBytes: 131_072n + BigInt(index),
      keyExpiry: 1_795_608_000n,
      stableID: `synthetic-native-stable-node-id-${(index + 1).toString(36).padStart(12, "0")}`,
      lastSeen: 1_735_689_600n,
      canReceiveFiles: true,
    };
  });
  try {
    await openSettings(page, fixture);
    await page.getByRole("link", { name: "Tailscale endpoint status", exact: true }).press("Enter");
    await expect(page.getByRole("heading", { name: initialTag, exact: true })).toBeVisible();
    await expect(page.getByText("Login required", { exact: true })).toBeVisible();

    const running = {
      endpointTag: largeTag, backendState: "Running", canShareFiles: true, unreadFileCount: 3,
      userGroups: [{ userID: 31n, peers }],
    };
    const largeBytes = fixture.publish({ endpoints: [running] });
    expect(largeBytes).toBeGreaterThan(256 * 1024);
    await expect(page.getByText("Running", { exact: true })).toBeVisible();
    const largeHeading = page.getByRole("heading", { name: largeTag, exact: true });
    await expect(largeHeading).toBeVisible();
    await expect(page.getByRole("heading", { name: initialTag, exact: true })).toHaveCount(0);
    const truncated = page.getByText("Some peers could not be displayed.", { exact: true });
    const unavailable = page.getByText("Topology details unavailable.", { exact: true });
    await expect(truncated).toBeVisible();
    await expect(unavailable).toHaveCount(0);
    const peerRows = page.getByRole("heading", { name: "Peer group 1", exact: true }).locator("..").getByRole("listitem");
    await expect(peerRows).toHaveCount(128);
    await expectPrivateFieldsHidden(page, [token, peers[0].stableID, peers.at(-1)!.stableID]);
    expect(fixture.subscriptions()).toBe(1);
    expect(fixture.canceled()).toBe(0);

    const endpoint = largeHeading.locator("..");
    await expect(endpoint.getByText("Unread Taildrop files", { exact: true })).toBeVisible();
    await expect(endpoint.getByText("3", { exact: true })).toBeVisible();
    await endpoint.getByRole("button", { name: "Mark inbox read", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Mark inbox read?", exact: true });
    await expect(dialog.getByText(largeTag, { exact: true })).toBeVisible();
    fixture.publish({ endpoints: [{ ...running, self: { stableID: largeTag } }] });
    await expect(dialog).toBeHidden();
    await expect(largeHeading).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "[redacted]", exact: true })).toBeVisible();
    await expect(page.getByText("Running", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark inbox read", exact: true })).toHaveCount(0);
    await expectPrivateFieldsHidden(page, [largeTag]);
    expect(fixture.unexpectedMethods).toEqual([]);

    const oversizedMarker = "synthetic-oversized-status-detail";
    const oversizedBytes = fixture.publish({ endpoints: [{
      endpointTag: oversizedMarker, backendState: "Running", stateText: oversizedMarker.repeat(140_000),
    }] });
    expect(oversizedBytes).toBeGreaterThan(4 * 1024 * 1024);
    await expect(page.getByText("Tailscale status exceeded the dashboard's response size limit.", { exact: true })).toBeVisible();
    await expect(truncated.or(unavailable)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: largeTag, exact: true })).toHaveCount(0);
    await expectPrivateFieldsHidden(page, [oversizedMarker]);
    expect(fixture.unexpectedMethods).toEqual([]);
  } finally {
    await fixture.close();
  }
});

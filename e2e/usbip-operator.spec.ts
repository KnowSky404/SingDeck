import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test, type Locator } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import {
  ConnectionEventsSchema,
  ServiceStatus_Type,
  ServiceStatusSchema,
  StartedAtSchema,
  USBBackend,
  USBDeviceState,
  USBIPServerStatusUpdateSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

test.use({ trace: "off" });

function frame(payload: Uint8Array, flag = 0) {
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function counter(service: Locator, label: string) {
  return service.getByText(label, { exact: true }).locator("..").locator("dd");
}

async function expectCounts(service: Locator, counts: Record<string, number>) {
  for (const [label, count] of Object.entries(counts)) {
    await expect(counter(service, label)).toHaveText(String(count));
  }
}

test("shows isolated USB/IP counts, hides native device details, and cancels on route exit", async ({ page, baseURL, isMobile }) => {
  if (!baseURL) throw new Error("The Playwright app URL is required.");
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const origin = new URL(baseURL).origin;
  const token = randomBytes(24).toString("hex");
  const privateMarker = "synthetic-usb-private";
  const serverA = "fixture-usb-a";
  const serverB = "fixture-usb-b";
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
  const unary = new Map([
    ["GetVersion", frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 })))],
    ["GetStartedAt", frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1_700_000_000_000n })))],
    ["GetDefaultLogLevel", empty],
    ["GetDeprecatedWarnings", empty],
  ]);
  const { USB_DEVICE_STATE_IDLE: idle, USB_DEVICE_STATE_ATTACHED: attached, USB_DEVICE_STATE_UNAVAILABLE: unavailable } = USBDeviceState;
  const {
    USB_BACKEND_DYNAMIC: dynamic, USB_BACKEND_LINUX_SYSFS: linux, USB_BACKEND_DARWIN_IOKIT: mac,
    USB_BACKEND_WINDOWS_VBOXUSB: windows, USB_BACKEND_UNSPECIFIED: unspecified,
  } = USBBackend;
  const unknownState = 99 as USBDeviceState;
  const unknownBackend = 99 as USBBackend;
  const device = (key: string, state: USBDeviceState, backend: USBBackend) => ({
    state, backend, busId: `${privateMarker}-bus-${key}`, stableId: `${privateMarker}-stable-${key}`,
    descriptor: {
      deviceId: `${privateMarker}-id-${key}`, serial: `${privateMarker}-serial-${key}`,
      product: `${privateMarker}-product-${key} ${token}`, vendorId: 43981,
    },
  });
  let subscriptions = 0;
  let cancellations = 0;
  let statusResponse: ServerResponse | undefined;
  const publish = (dynamicState: USBDeviceState) => {
    if (!statusResponse) throw new Error("Expected a live USB/IP status response.");
    statusResponse.write(frame(toBinary(USBIPServerStatusUpdateSchema, create(USBIPServerStatusUpdateSchema, {
      servers: [
        { serverTag: serverA, devices: [
          device("a1", dynamicState, dynamic), device("a2", attached, linux),
          device("a3", unavailable, mac), device("a4", unknownState, unknownBackend),
        ] },
        { serverTag: serverB, devices: [
          device("b1", idle, windows), device("b2", idle, windows), device("b3", unavailable, unspecified),
        ] },
      ],
    }))));
  };
  const server = createServer((request, response) => {
    request.resume();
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
    if (method === "SubscribeUSBIPServerStatus") {
      subscriptions++;
      statusResponse = response;
      response.once("close", () => { cancellations++; });
      publish(idle);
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
    return response.end(message ? Buffer.concat([message, trailer]) : unsupported);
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
    const entry = page.getByRole("link", { name: "USB/IP server status", exact: true });
    await expect(entry).toBeVisible();
    expect(subscriptions).toBe(0);
    await entry.press("Enter");
    await expect(page).toHaveURL(/#\/settings\/usbip$/);
    await expect(page.getByRole("heading", { name: "USB/IP server status", level: 1 })).toBeFocused();
    const first = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: serverA, exact: true }) });
    const second = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: serverB, exact: true }) });
    for (const service of [first, second]) await expect(service.getByText("Device backends", { exact: true })).toBeVisible();
    const firstCounts = {
      "Shared devices": 4, "Reported attached devices": 1, "Idle devices": 1,
      "Unavailable devices": 1, "Unknown device state": 1,
      Dynamic: 1, "Linux sysfs": 1, "macOS IOKit": 1, "Unknown backend": 1,
    };
    const secondCounts = {
      "Shared devices": 3, "Reported attached devices": 0, "Idle devices": 2,
      "Unavailable devices": 1, "Unknown device state": 0, "Windows VBoxUSB": 2, "Unknown backend": 1,
    };
    await expectCounts(first, firstCounts);
    await expectCounts(second, secondCounts);
    await expect(first.getByText("Windows VBoxUSB", { exact: true })).toHaveCount(0);
    await expect(second.getByText("Dynamic", { exact: true })).toHaveCount(0);

    publish(attached);
    await expectCounts(first, { ...firstCounts, "Reported attached devices": 2, "Idle devices": 0 });
    await expectCounts(second, secondCounts);
    expect(subscriptions).toBe(1);
    expect(await page.evaluate(([marker, secret]) => {
      const publicState = [document.body.innerHTML, location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
      return publicState.some((value) => value.includes(marker) || value.includes(secret));
    }, [privateMarker, token])).toBe(false);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const back = page.getByRole("link", { name: "Back to Settings", exact: true });
    await back.press("Enter");
    await expect(entry).toBeVisible();
    await expect.poll(() => cancellations).toBe(1);
    expect(subscriptions).toBe(1);
    await expect(page.getByText("Reported attached devices", { exact: true })).toHaveCount(0);
  } finally {
    await new Promise<void>((closed) => {
      server.close(() => closed());
      server.closeAllConnections();
    });
  }
});

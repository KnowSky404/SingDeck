import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createNativeClient } from "@/api/client";
import { projectUSBIPServers, USBIP_SERVER_LIMIT } from "@/api/usbip-status";
import { delay } from "@/api/errors";
import { InstanceSession } from "@/api/session";
import { initialSnapshot, type Snapshot } from "@/api/state";
import { WorkspaceContext, type Workspace } from "@/app/context";
import { defaultOverviewLayout } from "@/features/dashboard/overview-layout";
import { defaultProfile } from "@/features/instances/profiles";
import USBIPStatus from "@/features/settings/usbip";
import { translate } from "@/lib/i18n";
import { createMockClient } from "@/mocks/client";
import {
  ServiceStatusSchema,
  ServiceStatus_Type,
  USBIPServerStatusUpdateSchema,
  USBBackend,
  USBDeviceState,
} from "@/proto/daemon/started_service_pb";

const noop = () => undefined;
const workspace: Workspace = {
  profile: defaultProfile,
  profiles: [defaultProfile],
  defaultInstanceId: defaultProfile.id,
  session: new InstanceSession(createMockClient(), defaultProfile),
  snapshot: initialSnapshot(),
  theme: "system",
  language: "en",
  overviewLayout: defaultOverviewLayout,
  t: translate("en"),
  setTheme: noop,
  setLanguage: noop,
  setOverviewLayout: () => true,
  refreshOverviewLayout: noop,
  applyDisplayPreferences: () => true,
  defaultWorkspacePage: "/",
  setDefaultWorkspacePage: noop,
  selectProfile: noop,
  saveInstance: async () => defaultProfile.id,
  removeInstance: async () => undefined,
  setInstanceFavorite: async () => undefined,
  moveInstance: async () => undefined,
  setDefaultInstance: async () => undefined,
  saveProfile: noop,
  probeProfile: async () => undefined,
  captureInstanceOverviewAuthority: () => new AbortController().signal,
  sampleSavedInstance: async () => ({ kind: "unavailable" }),
  connectionFormRevision: 0,
  connect: noop,
  disconnect: noop,
  forgetSavedConnection: noop,
  forgetAllSavedCredentials: noop,
  credentialMode: "unavailable",
  savedCredentialProfiles: [],
  hasSavedCredentials: false,
  prepareEnableProfileCredentials: () => async () => undefined,
  useSavedCredential: noop,
  forgetProfileCredential: async () => undefined,
  token: "",
  restoring: false,
  disconnecting: false,
  restoredConnection: false,
  remembering: false,
};

function renderStatus(snapshot: Snapshot) {
  return renderToStaticMarkup(createElement(WorkspaceContext.Provider, {
    value: { ...workspace, snapshot },
  }, createElement(USBIPStatus)));
}

it.each([false, true])("only shows the reported attached count when ready: %s", (serviceActionsReady) => {
  const html = renderStatus({
    ...initialSnapshot(),
    phase: "connected",
    service: create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED }),
    serviceActionsReady,
    usbipServers: [{
      tag: "server", deviceCount: 2, attachedCount: 1, idleCount: 1, unavailableCount: 0, unknownStateCount: 0,
      backends: { dynamic: 2, linuxSysfs: 0, darwinIOKit: 0, windowsVBoxUSB: 0, unknown: 0 },
    }],
  });

  expect(html).toContain("<dt>Shared devices</dt><dd>2</dd>");
  expect(html.includes("Reported attached devices")).toBe(serviceActionsReady);
  expect(html.includes("<dt>Idle devices</dt><dd>1</dd>")).toBe(serviceActionsReady);
  expect(html.includes("<dt>Dynamic</dt><dd>2</dd>")).toBe(serviceActionsReady);
  expect(html.includes("<dt>Reported attached devices</dt><dd>1</dd>")).toBe(serviceActionsReady);
});

it.each([
  [ServiceStatus_Type.IDLE, "The core service is stopped. Start it to view USB/IP status."],
  [ServiceStatus_Type.FATAL, "The service reported a fatal error. Inspect the instance locally."],
])("shows unavailable USB/IP status when the API is connected and the service is %s", (status, expected) => {
  const service = create(ServiceStatusSchema, { status, errorMessage: "untrusted lifecycle detail" });
  const snapshot = { ...initialSnapshot(), phase: "connected", service } as const;
  const html = renderStatus(snapshot);

  expect(html).toContain(expected);
  expect(html).not.toContain("Waiting for USB/IP status…");
  expect(html).not.toContain("untrusted lifecycle detail");
});

it.each([false, true])("stops USB/IP detail when metadata revalidation fails (initial frame received: %s)", async (received) => {
  vi.useFakeTimers();
  const client = createMockClient();
  let failValidation!: () => void;
  const validation = new Promise<void>((resolve) => { failValidation = resolve; });
  const getVersion = vi.fn(client.getVersion).mockImplementationOnce(client.getVersion)
    .mockImplementation(async () => {
      await validation;
      throw new ConnectError("fixture metadata failure", Code.Unavailable);
    });
  const usbip = vi.fn<typeof client.subscribeUSBIPServerStatus>(async function* (_, options) {
    if (received) yield create(USBIPServerStatusUpdateSchema, { servers: [{ serverTag: "fixture-usb-server" }] });
    await delay(60_000, options!.signal!);
  });
  const session = new InstanceSession(
    { ...client, getVersion, subscribeUSBIPServerStatus: usbip },
    { ...defaultProfile, preferences: { ...defaultProfile.preferences, autoReconnect: false } },
  );
  try {
    session.connect();
    await vi.advanceTimersByTimeAsync(500);
    session.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(getVersion).toHaveBeenCalledTimes(2);
    expect(usbip).toHaveBeenCalledTimes(1);
    expect(Boolean(session.getSnapshot().usbipServers)).toBe(received);

    failValidation();
    await vi.advanceTimersByTimeAsync(200);
    const snapshot = session.getSnapshot();
    expect(snapshot).toMatchObject({ phase: "error", loaded: { status: true, usbip: false } });
    expect(snapshot.streamErrors.usbip).toBeUndefined();
    expect(snapshot.usbipServers).toBeUndefined();
    expect(usbip.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    const html = renderStatus(snapshot);
    expect(html).toContain("Reconnect to the core to view USB/IP status.");
    expect(html).not.toContain("fixture-usb-server");
    expect(html).not.toContain("Waiting for USB/IP status…");
    session.setDetailChannel("connections");
    session.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(usbip).toHaveBeenCalledTimes(1);
  } finally {
    session.disconnect();
    vi.useRealTimers();
  }
});

it("caps USB/IP servers while classifying every reported device and dropping descriptor data", () => {
  const serverTag = "x".repeat(200);
  const { servers } = create(USBIPServerStatusUpdateSchema, { servers: [
    { serverTag, devices: [
      { backend: USBBackend.USB_BACKEND_DYNAMIC, state: USBDeviceState.USB_DEVICE_STATE_IDLE,
        descriptor: { serial: "fixture-serial", product: "fixture-product" }, stableId: "fixture-stable", busId: "fixture-bus" },
      { backend: USBBackend.USB_BACKEND_LINUX_SYSFS, state: USBDeviceState.USB_DEVICE_STATE_ATTACHED },
      { backend: USBBackend.USB_BACKEND_DARWIN_IOKIT, state: USBDeviceState.USB_DEVICE_STATE_UNAVAILABLE },
      { backend: USBBackend.USB_BACKEND_WINDOWS_VBOXUSB, state: 20 as USBDeviceState },
      { backend: 20 as USBBackend, state: USBDeviceState.USB_DEVICE_STATE_IDLE },
      {},
    ] },
    { serverTag: "separate-server", devices: [{ backend: USBBackend.USB_BACKEND_DYNAMIC }] },
    ...Array.from({ length: USBIP_SERVER_LIMIT }, (_, index) => ({ serverTag: `fixture-${index}` })),
  ] });

  const result = projectUSBIPServers(servers, (value) => value);
  expect(result).toHaveLength(USBIP_SERVER_LIMIT);
  expect(result[0]).toEqual({
    tag: serverTag.slice(0, 160), deviceCount: 6, idleCount: 3, attachedCount: 1, unavailableCount: 1, unknownStateCount: 1,
    backends: { dynamic: 1, linuxSysfs: 1, darwinIOKit: 1, windowsVBoxUSB: 1, unknown: 2 },
  });
  expect(result[1]).toMatchObject({
    tag: "separate-server", deviceCount: 1, idleCount: 1, attachedCount: 0,
    backends: { dynamic: 1, linuxSysfs: 0, darwinIOKit: 0, windowsVBoxUSB: 0, unknown: 0 },
  });
  expect(JSON.stringify(result)).not.toMatch(/fixture-(?:serial|product|stable|bus)/);
});

it("rejects a USB/IP response larger than the frame budget before decoding its payload", async () => {
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(1, 256 * 1024 + 1);
  const pull = vi.fn();
  const cancel = vi.fn();
  const client = createNativeClient("http://127.0.0.1:9090", "", async () => new Response(
    new ReadableStream({
      start(controller) { controller.enqueue(header); },
      pull,
      cancel,
    }, { highWaterMark: 0 }),
    { headers: { "content-type": "application/grpc-web+proto" } },
  ));

  const usbip = client.subscribeUSBIPServerStatus({})[Symbol.asyncIterator]();
  await expect(usbip.next()).rejects.toMatchObject({ code: Code.ResourceExhausted });
  expect(pull).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
});

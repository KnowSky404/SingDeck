import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { InstanceSession } from "@/api/session";
import { createMockClient, MockControl } from "@/mocks/client";
import { defaultProfile, mockProfile } from "@/features/instances/profiles";
import {
  ConnectionSchema,
  ConnectionEventsSchema,
  ConnectionEventType,
  GroupsSchema,
  VersionSchema,
  StatusSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  LogSchema,
  NotificationEventSchema,
  USBDeviceState,
  USBIPServerStatusUpdateSchema,
  OpenConnectStatusUpdateSchema,
  OpenVPNStatusUpdateSchema,
  type Version,
} from "@/proto/daemon/started_service_pb";
import { CONNECTION_LIMIT } from "@/api/state";
import { delay, describeError } from "@/api/errors";

const sessions: InstanceSession[] = [];
function session(
  control = new MockControl(),
  client = createMockClient(control),
  profile = mockProfile,
) {
  const s = new InstanceSession(client, profile);
  sessions.push(s);
  return s;
}
afterEach(() => {
  sessions.forEach((s) => s.disconnect());
  sessions.length = 0;
  vi.useRealTimers();
});
describe("session lifecycle", () => {
  it("reserves native transport while established streams survive a terminal Status failure", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const subscribeServiceStatus = vi.spyOn(client, "subscribeServiceStatus");
    const s = session(undefined, {
      ...client,
      async *subscribeStatus(_, options) {
        yield create(StatusSchema);
        await delay(1000, options!.signal!);
        throw new ConnectError("terminal Status fixture", Code.PermissionDenied);
      },
    }, defaultProfile);
    const transportWhenConnecting: boolean[] = [];
    const unsubscribe = s.subscribe(() => {
      if (s.getSnapshot().phase === "connecting") transportWhenConnecting.push(s.hasActiveNativeTransport());
    });

    expect(s.hasActiveNativeTransport()).toBe(false);
    s.connect();
    expect(transportWhenConnecting).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(s.getSnapshot().phase).toBe("error");
    const serviceSignal = subscribeServiceStatus.mock.calls[0]?.[1]?.signal;
    expect(serviceSignal?.aborted).toBe(false);
    expect(s.hasActiveNativeTransport()).toBe(true);
    s.disconnect();
    expect(serviceSignal?.aborted).toBe(true);
    expect(s.hasActiveNativeTransport()).toBe(false);
    unsubscribe();
  });

  it("recovers mode discovery after a transient error without interrupting monitoring", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const probe = vi.spyOn(client, "getClashModeStatus")
      .mockRejectedValueOnce(new ConnectError("temporary", Code.Unavailable));
    const s = session(undefined, client);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(s.getSnapshot().capabilities.clashMode.status).toBe("error");
    expect(s.getSnapshot().phase).toBe("connected");
    await vi.advanceTimersByTimeAsync(1000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(s.getSnapshot().capabilities.clashMode.status).toBe("supported");
    expect(s.getSnapshot().currentClashMode).toBe("Balanced");
    expect(s.getSnapshot().loaded.clashMode).toBeFalsy();
  });
  it("keeps the last live Clash Mode until the core confirms and cancels when the slot changes", async () => {
    vi.useFakeTimers();
    const setClashMode = vi.fn(async () => create(EmptySchema));
    const s = session(undefined, { ...createMockClient(), setClashMode });
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    s.setDetailChannel("clashMode");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().currentClashMode).toBe("Balanced");
    s.setInventoryEnabled(false);
    expect(s.getSnapshot().loaded.clashMode).toBe(true);
    const missing = await s.setClashMode("missing").catch((error: unknown) => ConnectError.from(error));
    expect(missing).toMatchObject({ code: Code.InvalidArgument });
    expect(setClashMode).not.toHaveBeenCalled();
    const confirmation = expect(s.setClashMode("Low latency"))
      .rejects.toMatchObject({ code: Code.DeadlineExceeded });
    await vi.advanceTimersByTimeAsync(400);
    expect(s.getSnapshot()).toMatchObject({ currentClashMode: "Balanced", changingClashMode: true });
    await vi.advanceTimersByTimeAsync(8000);
    await confirmation;
    expect(s.getSnapshot().changingClashMode).toBeUndefined();
    const canceled = expect(s.setClashMode("Low latency"))
      .rejects.toMatchObject({ code: Code.Canceled });
    s.setDetailChannel("outbounds");
    await canceled;
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().loaded).toMatchObject({ connections: false, outbounds: true, clashMode: false });
    expect(s.getSnapshot().changingClashMode).toBeUndefined();
  });
  it("converts nanosecond intervals and byte deltas to rates, ignoring the first sample", async () => {
    vi.useFakeTimers();
    let interval = 0n;
    const client = createMockClient();
    const s = new InstanceSession(
      {
        ...client,
        async *subscribeStatus(request, options) {
          interval = BigInt(request.interval ?? 0);
          yield create(StatusSchema, {
            trafficAvailable: true,
            uplink: 9999n,
            downlink: 9999n,
          });
          await delay(2000, options!.signal!);
          yield create(StatusSchema, {
            trafficAvailable: true,
            uplink: 200n,
            downlink: 5000n,
          });
          await delay(100000, options!.signal!);
        },
      },
      {
        ...mockProfile,
        preferences: { ...mockProfile.preferences, intervalMs: 2000 },
      },
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    expect(s.getSnapshot().runtime.samples[0]?.down).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2100);
    expect(interval).toBe(2_000_000_000n);
    expect(s.getSnapshot().runtime.samples.at(-1)).toMatchObject({ up: 100, down: 2500 });
  });
  it("validates the reported version before masking the effective token in snapshots", async () => {
    vi.useFakeTimers();
    const marker = "1.14.123";
    const reported = create(VersionSchema, { version: marker, apiVersion: 4 });
    const s = new InstanceSession(
      { ...createMockClient(), getVersion: async () => reported },
      mockProfile,
      `${marker} \t`,
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    const { phase, version } = s.getSnapshot();
    expect(phase).toBe("connected");
    expect(version).toMatchObject({ version: "[redacted]", apiVersion: 4 });
    expect(reported.version).toBe(marker);
    await vi.advanceTimersByTimeAsync(500);
    expect(s.getSnapshot().version).toBe(version);
    s.disconnect();
    expect(s.getSnapshot().version).toBeUndefined();
  });
  it("redacts credentials before any page or log export can consume a received message", async () => {
    vi.useFakeTimers();
    const marker = "synthetic-log-marker";
    const pasted = `${marker} \t`;
    const client = createMockClient();
    const s = new InstanceSession(
      {
        ...client,
        async *subscribeLog(_, options) {
          yield create(LogSchema, {
            messages: [
              { message: `server echoed ${marker} twice: ${marker}` },
              { message: `server echoed ${pasted}` },
            ],
          });
          await delay(100000, options!.signal!);
        },
      },
      mockProfile,
      pasted,
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    expect(s.getSnapshot().logs.map(({ message, text }) => [message, text])).toEqual([
      ["server echoed [redacted] twice: [redacted]", "server echoed [redacted] twice: [redacted]"],
      ["server echoed [redacted] \t", "server echoed [redacted] \t"],
    ]);
  });

  it("keeps the current logs until the core sends a reset after acknowledging clear", async () => {
    vi.useFakeTimers();
    const s = session();
    await expect(s.clearCoreLogs()).rejects.toMatchObject({
      code: Code.Unavailable,
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const original = s.getSnapshot().logs;
    expect(original.length).toBeGreaterThan(0);
    const request = s.clearCoreLogs();
    await vi.advanceTimersByTimeAsync(300);
    await request;
    expect(s.getSnapshot().logs).toEqual(original);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.getSnapshot().logs).toEqual([]);
  });

  it("connects, confirms node changes from subscriptions, and does not fake a rejected selection", async () => {
    vi.useFakeTimers();
    const control = new MockControl(),
      s = session(control);
    s.connect();
    await vi.advanceTimersByTimeAsync(400);
    expect(s.getSnapshot().phase).toBe("connected");
    const select = s.selectOutbound("Primary route", "Singapore 01");
    await vi.advanceTimersByTimeAsync(500);
    await select;
    expect(s.getSnapshot().groups?.[0].selected).toBe("Singapore 01");
    control.setFailNext(true);
    const failure = expect(
      s.selectOutbound("Primary route", "Tokyo 01"),
    ).rejects.toMatchObject({ code: Code.PermissionDenied });
    await vi.advanceTimersByTimeAsync(500);
    await failure;
    expect(s.getSnapshot().groups?.[0].selected).toBe("Singapore 01");
  });
  it("reconnects streams after a transient outage and clears cached data on disconnect", async () => {
    vi.useFakeTimers();
    const control = new MockControl(),
      s = session(control);
    s.connect();
    await vi.advanceTimersByTimeAsync(1200);
    control.setOffline(true);
    await vi.advanceTimersByTimeAsync(1800);
    expect(s.getSnapshot().phase).toBe("reconnecting");
    control.setOffline(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.getSnapshot().phase).toBe("connected");
    expect(s.getSnapshot().streamErrors.status).toBeUndefined();
    s.disconnect();
    await vi.advanceTimersByTimeAsync(10000);
    expect(s.getSnapshot()).toMatchObject({ phase: "disconnected", logs: [] });
    expect(s.getSnapshot().connections.size).toBe(0);
    expect(s.getSnapshot().groups).toBeUndefined();
  });
  it("shares the detail subscription and ignores native data after leaving the notification page", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const connections = vi.fn(client.subscribeConnections);
    const modes = vi.fn(client.subscribeClashMode);
    const inventory = vi.fn(client.subscribeOutbounds);
    const notifications = vi.fn<typeof client.subscribeNotifications>(async function* () {
      yield create(NotificationEventSchema, {
        event: { case: "send", value: { identifier: "taildrop/peer/password=reset.txt", typeID: 1, title: "Live message" } },
      });
      await delay(2000, new AbortController().signal);
      yield create(NotificationEventSchema, {
        event: { case: "send", value: { identifier: "late", typeID: 1, title: "Late message" } },
      });
    });
    const s = session(undefined, {
      ...client, subscribeConnections: connections, subscribeNotifications: notifications,
      subscribeClashMode: modes, subscribeOutbounds: inventory,
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(400);
    expect(notifications).not.toHaveBeenCalled();
    expect(connections.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false);
    expect(s.getSnapshot().notifications).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "configuration" })]));
    s.setDetailChannel("notifications");
    expect(connections.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().notifications[0]).toMatchObject({ source: "native", title: "Live message" });
    expect(s.getSnapshot().notifications[0].id).toMatch(/^native:\d+$/);
    expect(JSON.stringify(s.getSnapshot().notifications)).not.toContain("password=reset.txt");
    s.setDetailChannel("clashMode");
    expect(notifications.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().loaded).toMatchObject({ notifications: false, clashMode: true, connections: false });
    expect(modes.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false);
    s.setInventoryEnabled(true);
    expect(modes.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().loaded).toMatchObject({ clashMode: false, outbounds: true });
    expect(inventory.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false);
    s.setDetailChannel("connections");
    expect(inventory.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2100);
    expect(s.getSnapshot().loaded.connections).toBe(true);
    expect(s.getSnapshot().notifications.filter((entry) => entry.source === "native")).toHaveLength(1);
    s.disconnect();
    expect(s.getSnapshot().notifications).toHaveLength(0);
    expect(session().getSnapshot().notifications).toHaveLength(0);
  });
  it("keeps only safe native VPN state and discards prior scopes on switch and stop", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const reflected = "fixture\tvpn-marker";
    const sensitive = "synthetic-unsafe-vpn-detail";
    const openconnect = vi.fn<typeof client.subscribeOpenConnectStatus>(async function* () {
      yield create(OpenConnectStatusUpdateSchema, {
        endpoints: [
          {
            endpointTag: reflected,
            state: "connecting",
            stateText: sensitive,
            error: sensitive,
            authChallenge: {
              id: sensitive,
              challenge: { case: "form", value: { fields: [{ name: "password", value: sensitive }] } },
            },
            tunnelInfo: { server: sensitive },
          },
          { endpointTag: "a".repeat(161), state: sensitive },
          ...Array.from({ length: 100 }, () => ({ endpointTag: "fixture", state: "connected" })),
        ],
      });
      await delay(1000, new AbortController().signal);
      yield create(OpenConnectStatusUpdateSchema, { endpoints: [{ endpointTag: "late-openconnect" }] });
    });
    const openvpn = vi.fn<typeof client.subscribeOpenVPNStatus>(async function* (_, options) {
      const signal = options!.signal!;
      yield create(OpenVPNStatusUpdateSchema);
      await delay(300, signal);
      yield create(OpenVPNStatusUpdateSchema, {
        endpoints: [{
          endpointTag: encodeURIComponent(reflected),
          state: "auth-pending",
          stateText: sensitive,
          error: sensitive,
          challenge: { username: sensitive, message: sensitive, url: sensitive },
          tunnelInfo: { server: sensitive },
        }],
      });
      await delay(60_000, signal);
    });
    const s = new InstanceSession({
      ...client,
      subscribeOpenConnectStatus: openconnect,
      subscribeOpenVPNStatus: openvpn,
      async *subscribeServiceStatus(_, options) {
        const signal = options!.signal!;
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await delay(2500, signal);
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STOPPING });
        await delay(60_000, signal);
      },
    }, defaultProfile, reflected);
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(openconnect).not.toHaveBeenCalled();
    expect(openvpn).not.toHaveBeenCalled();

    s.setDetailChannel("openconnect");
    await vi.advanceTimersByTimeAsync(200);
    const status = s.getSnapshot().vpnStatus;
    expect(status?.endpoints).toHaveLength(100);
    expect(status?.truncated).toBe(true);
    expect(status?.endpoints.slice(0, 2)).toEqual([
      { tag: "[redacted]", state: "connecting" },
      { tag: "a".repeat(160), state: "unknown" },
    ]);
    expect(openvpn).not.toHaveBeenCalled();

    s.setDetailChannel("openvpn");
    expect(s.getSnapshot().vpnStatus).toBeUndefined();
    expect(openconnect.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(s.getSnapshot().vpnStatus).toEqual({ endpoints: [], truncated: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.getSnapshot().vpnStatus).toEqual({
      endpoints: [{ tag: "[redacted]", state: "auth-pending" }],
      truncated: false,
    });
    expect(openconnect).toHaveBeenCalledTimes(1);
    expect(openvpn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(s.getSnapshot().vpnStatus).toBeUndefined();
    expect(openvpn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("starts only the selected VPN stream after initial boot readiness", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    let allowBoot!: () => void;
    const bootReady = new Promise<void>((resolve) => { allowBoot = resolve; });
    const getStartedAt = vi.fn<typeof client.getStartedAt>(async (...args) => {
      await bootReady;
      return client.getStartedAt(...args);
    });
    const openconnect = vi.fn(client.subscribeOpenConnectStatus);
    const openvpn = vi.fn<typeof client.subscribeOpenVPNStatus>(async function* (_, options) {
      yield create(OpenVPNStatusUpdateSchema);
      await delay(60_000, options!.signal!);
    });
    const s = session(undefined, { ...client, getStartedAt,
      subscribeOpenConnectStatus: openconnect, subscribeOpenVPNStatus: openvpn,
    }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(getStartedAt).toHaveBeenCalledTimes(1);
    s.setDetailChannel("openconnect");
    s.setDetailChannel("openvpn");
    await vi.advanceTimersByTimeAsync(200);
    expect(openconnect).not.toHaveBeenCalled();
    expect(openvpn).not.toHaveBeenCalled();

    allowBoot();
    await vi.advanceTimersByTimeAsync(200);
    expect(openconnect).not.toHaveBeenCalled();
    expect(openvpn).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().loaded.openvpn).toBe(true);
  });

  it.each([4, 5])("waits for primary recovery before dispatching VPN status on API %s", async (apiVersion) => {
    vi.useFakeTimers();
    const client = createMockClient();
    let interrupt!: () => void;
    const loseStatus = new Promise<void>((resolve) => { interrupt = resolve; });
    let validate!: (version: Version) => void;
    const validation = new Promise<Version>((resolve) => { validate = resolve; });
    let publishStatus!: () => void;
    const replacementStatus = new Promise<void>((resolve) => { publishStatus = resolve; });
    let statusAttempts = 0;
    const subscribeStatus = vi.fn<typeof client.subscribeStatus>(async function* (_, options) {
      if (statusAttempts++ === 0) {
        yield create(StatusSchema);
        await loseStatus;
        throw new ConnectError("controlled status interruption", Code.Unavailable);
      }
      await replacementStatus;
      yield create(StatusSchema);
      await delay(60_000, options!.signal!);
    });
    const getVersion = vi.fn(client.getVersion);
    const openconnect = vi.fn<typeof client.subscribeOpenConnectStatus>(async function* (_, options) {
      yield create(OpenConnectStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", state: "connecting" }] });
      await delay(60_000, options!.signal!);
    });
    const openvpn = vi.fn<typeof client.subscribeOpenVPNStatus>(async function* (_, options) {
      yield create(OpenVPNStatusUpdateSchema);
      await delay(60_000, options!.signal!);
    });
    const s = session(undefined, { ...client, getVersion, subscribeStatus,
      subscribeOpenConnectStatus: openconnect, subscribeOpenVPNStatus: openvpn,
    }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    s.setDetailChannel("openconnect");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().vpnStatus?.endpoints).toEqual([{ tag: "fixture", state: "connecting" }]);

    getVersion.mockClear().mockImplementationOnce(() => validation);
    interrupt();
    await vi.advanceTimersByTimeAsync(1100);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(openconnect.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(s.getSnapshot().vpnStatus).toBeUndefined();
    s.setDetailChannel("openvpn");
    expect(openvpn).not.toHaveBeenCalled();
    validate(create(VersionSchema, { version: "1.14.0", apiVersion }));
    await vi.advanceTimersByTimeAsync(200);
    expect(openvpn).not.toHaveBeenCalled();
    if (apiVersion === 5) {
      expect(s.getSnapshot().phase).toBe("error");
      return;
    }
    expect(subscribeStatus).toHaveBeenCalledTimes(2);
    publishStatus();
    await vi.advanceTimersByTimeAsync(300);
    expect(s.getSnapshot()).toMatchObject({ phase: "connected", loaded: { openvpn: true } });
    expect(openconnect).toHaveBeenCalledTimes(1);
    expect(openvpn).toHaveBeenCalledTimes(1);
  });

  it("clears a VPN detail error while the same route waits for a fresh subscription", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const subscribeStatus = vi.fn(client.subscribeStatus).mockImplementationOnce(async function* (_, options) {
      yield create(StatusSchema);
      await delay(900, options!.signal!);
      throw new ConnectError("controlled status interruption", Code.Unavailable);
    });
    const subscribeOpenConnectStatus = vi.fn<typeof client.subscribeOpenConnectStatus>(async function* (_, options) {
      await delay(500, options!.signal!);
      yield create(OpenConnectStatusUpdateSchema, { endpoints: [{ endpointTag: "fixture", state: "connecting" }] });
      await delay(60_000, options!.signal!);
    }).mockImplementationOnce(() => {
      throw new ConnectError("controlled VPN absence", Code.NotFound);
    });
    const s = session(undefined, { ...client, subscribeStatus, subscribeOpenConnectStatus }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    s.setDetailChannel("openconnect");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().streamErrors.openconnect).toBeTruthy();
    expect(s.getSnapshot().capabilities.openconnect.code).toBe(Code.NotFound);

    await vi.advanceTimersByTimeAsync(250);
    expect(s.getSnapshot().phase).toBe("reconnecting");
    expect(s.getSnapshot().streamErrors.openconnect).toBeUndefined();
    expect(subscribeOpenConnectStatus).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1150);
    expect(subscribeOpenConnectStatus).toHaveBeenCalledTimes(2);
    expect(s.getSnapshot().capabilities.openconnect.code).toBe(Code.NotFound);
    expect(s.getSnapshot().streamErrors.openconnect).toBeUndefined();
    expect(s.getSnapshot().vpnStatus).toBeUndefined();

    await vi.advanceTimersByTimeAsync(500);
    expect(s.getSnapshot().vpnStatus?.endpoints).toEqual([{ tag: "fixture", state: "connecting" }]);
  });

  it.each([
    ["openconnect", false],
    ["openconnect", true],
    ["openvpn", false],
    ["openvpn", true],
  ] as const)("confirms a %s detail rejection before changing authentication (primary denied: %s)",
    async (protocol, primaryDenied) => {
      vi.useFakeTimers();
      const client = createMockClient();
      const method = protocol === "openconnect" ? "subscribeOpenConnectStatus" : "subscribeOpenVPNStatus";
      const getVersion = vi.fn(client.getVersion);
      const subscribeVpn = vi.fn(() => { throw new ConnectError("detail private text", Code.Unauthenticated); });
      const s = session(undefined, { ...client, getVersion, [method]: subscribeVpn }, defaultProfile);
      s.connect();
      await vi.advanceTimersByTimeAsync(500);

      let confirm!: () => void;
      const confirmation = new Promise<Version>((resolve, reject) => {
        confirm = () => {
          if (primaryDenied) reject(new ConnectError("primary private text", Code.Unauthenticated));
          else resolve(create(VersionSchema, { version: "1.14.0", apiVersion: 4 }));
        };
      });
      getVersion.mockClear().mockImplementationOnce(() => confirmation);
      s.setDetailChannel(protocol);
      await vi.advanceTimersByTimeAsync(200);
      expect(s.getSnapshot().streamErrors[protocol]).toBeTruthy();
      expect(s.getSnapshot().streamErrors[protocol]).not.toContain("detail private text");
      expect(s.getSnapshot().authenticationFailed).toBeFalsy();
      expect(getVersion).toHaveBeenCalledTimes(1);
      confirm();
      await vi.advanceTimersByTimeAsync(300);
      expect(Boolean(s.getSnapshot().authenticationFailed)).toBe(primaryDenied);
      expect(subscribeVpn).toHaveBeenCalledTimes(1);
      expect(getVersion).toHaveBeenCalledTimes(1);
    },
  );

  it("limits USB/IP snapshots to the open detail scope and distinguishes absence from an unsupported stream", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const connections = vi.fn(client.subscribeConnections);
    const reflected = "fixture\tmarker";
    let opens = 0;
    const usbip = vi.fn<typeof client.subscribeUSBIPServerStatus>(async function* () {
      opens++;
      if (opens === 3) throw new ConnectError("untrusted core error", Code.NotFound);
      yield create(USBIPServerStatusUpdateSchema, {
        servers: opens === 1
          ? [
            {
              serverTag: `raw-${reflected}`,
              devices: [
                { state: USBDeviceState.USB_DEVICE_STATE_ATTACHED, busId: "ignored-device-detail" },
                { state: USBDeviceState.USB_DEVICE_STATE_ATTACHED, stableId: "ignored-stable-id" },
                {},
                { state: USBDeviceState.USB_DEVICE_STATE_UNAVAILABLE },
                { state: 99 as USBDeviceState },
              ],
            },
            { serverTag: encodeURIComponent(reflected) },
          ]
          : [],
      });
      await delay(1000, new AbortController().signal);
      yield create(USBIPServerStatusUpdateSchema, { servers: [{ serverTag: "late" }] });
    });
    const s = new InstanceSession({
      ...client,
      subscribeConnections: connections,
      subscribeUSBIPServerStatus: usbip,
    }, mockProfile, reflected);
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(usbip).not.toHaveBeenCalled();

    s.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(connections.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    expect(s.getSnapshot().usbipServers).toEqual([
      {
        tag: "[redacted]", deviceCount: 5, attachedCount: 2, idleCount: 1, unavailableCount: 1, unknownStateCount: 1,
        backends: { dynamic: 0, linuxSysfs: 0, darwinIOKit: 0, windowsVBoxUSB: 0, unknown: 5 },
      },
      {
        tag: "[redacted]", deviceCount: 0, attachedCount: 0, idleCount: 0, unavailableCount: 0, unknownStateCount: 0,
        backends: { dynamic: 0, linuxSysfs: 0, darwinIOKit: 0, windowsVBoxUSB: 0, unknown: 0 },
      },
    ]);

    s.setDetailChannel("connections");
    expect(usbip.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.getSnapshot().usbipServers).toBeUndefined();
    expect(s.getSnapshot().loaded.connections).toBe(true);

    s.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().usbipServers).toEqual([]);
    expect(s.getSnapshot().capabilities.usbip.status).toBe("supported");
    s.setDetailChannel("connections");
    s.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().usbipServers).toBeUndefined();
    expect(s.getSnapshot().capabilities.usbip).toMatchObject({ status: "unavailable", code: Code.NotFound });
    expect(s.getSnapshot().streamErrors.usbip).not.toContain("untrusted core error");
    await vi.advanceTimersByTimeAsync(1500);
    expect(usbip).toHaveBeenCalledTimes(3);
  });

  it("keeps the daemon notification subscription across service recovery", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const notifications = vi.fn(client.subscribeNotifications);
    const s = session(undefined, {
      ...client, subscribeNotifications: notifications,
      async *subscribeServiceStatus(_, options) {
        const signal = options!.signal!;
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await delay(1200, signal);
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STOPPING });
        await delay(300, signal);
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    s.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.getSnapshot().serviceActionsReady).toBe(true);
    expect(s.getSnapshot().capabilities.notifications.status).toBe("supported");
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(notifications.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });
  it("shows a quiet native retry as awaiting an event", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    let attempts = 0;
    const s = session(undefined, {
      ...client,
      async *subscribeNotifications(_, options) {
        if (++attempts === 1) throw new ConnectError("temporary", Code.Unavailable);
        await delay(60_000, options!.signal!);
        yield create(NotificationEventSchema, {
          event: { case: "send", value: { identifier: "after-idle", title: "After the quiet period" } },
        });
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(400);
    s.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.getSnapshot().streamErrors.notifications).toBeDefined();
    await vi.advanceTimersByTimeAsync(1100);
    expect(attempts).toBe(2);
    expect(s.getSnapshot().streamErrors.notifications).toBeUndefined();
    expect(s.getSnapshot().loaded.notifications).toBe(false);
  });
  it("bounds connection history and evicts closed records before active connections", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const closeConnection = vi.fn(client.closeConnection);
    const s = session(new MockControl(), {
      ...client,
      closeConnection,
      async *subscribeConnections(_, options) {
        yield create(ConnectionEventsSchema, {
          reset: true,
          events: [
            ...Array.from({ length: CONNECTION_LIMIT }, (_, i) => ({
              id: `active-${i}`,
              connection: create(ConnectionSchema, { id: `active-${i}` }),
            })),
            {
              id: "closed-1",
              connection: create(ConnectionSchema, {
                id: "closed-1",
                closedAt: 1n,
              }),
            },
            {
              id: "closed-2",
              connection: create(ConnectionSchema, {
                id: "closed-2",
                closedAt: 2n,
              }),
            },
          ],
        });
        await delay(60_000, options!.signal!);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    const snapshot = s.getSnapshot();
    expect(snapshot.connections.size).toBe(CONNECTION_LIMIT);
    expect(snapshot.connections.has("active-0")).toBe(true);
    expect(snapshot.connections.has("closed-1")).toBe(false);
    expect(snapshot.connectionOverflow).toBe(true);
    expect(snapshot.serviceActionsReady).toBe(true);
    await expect(s.closeConnectionBatch({ ...snapshot, ids: ["active-0"] })).resolves.toMatchObject({ unsent: 1 });
    expect(closeConnection).not.toHaveBeenCalled();
  });
  it("keeps outbound aliases through reordered resets and never reuses an evicted ordinal in the session", async () => {
    vi.useFakeTimers();
    const reset = (outbounds: string[]) => create(ConnectionEventsSchema, {
      reset: true,
      events: outbounds.map((outbound) => ({ id: outbound, connection: { id: outbound, outbound } })),
    });
    const full = Array.from({ length: CONNECTION_LIMIT }, (_, index) => `outbound-${index}`);
    const s = session(undefined, {
      ...createMockClient(),
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        yield reset(["alpha", "beta"]);
        for (const outbounds of [["beta", "alpha"], ["beta", "gamma"], ["gamma", "alpha"], full, ["alpha"]]) {
          await delay(500, signal);
          yield reset(outbounds);
        }
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(350);
    const current = () => s.getSnapshot().connectionOutboundOrdinals;
    const first = current();
    expect(first.size).toBe(2);
    const original = first.get("alpha");
    await vi.advanceTimersByTimeAsync(500);
    expect(current()).toBe(first);
    await vi.advanceTimersByTimeAsync(500);
    expect(current().get("beta")).toBe(first.get("beta"));
    expect(current().get("gamma")).toBeGreaterThan(Math.max(...first.values()));
    await vi.advanceTimersByTimeAsync(500);
    expect(current().get("alpha")).toBe(original);
    await vi.advanceTimersByTimeAsync(500);
    expect(current().size).toBe(CONNECTION_LIMIT);
    const highest = Math.max(...current().values());
    await vi.advanceTimersByTimeAsync(500);
    expect(current().get("alpha")).toBeGreaterThan(highest);
    s.disconnect();
    expect(current().size).toBe(0);
    s.connect();
    await vi.advanceTimersByTimeAsync(350);
    expect(current()).toEqual(first);
  });
  it.each(["reset", "closed"])("rejects stale published active rows after a pending %s", async (event) => {
    vi.useFakeTimers();
    const client = createMockClient();
    const closeAllConnections = vi.fn().mockResolvedValue(create(EmptySchema));
    const s = session(new MockControl(), {
      ...client,
      closeAllConnections,
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        yield create(ConnectionEventsSchema, {
          reset: true,
          events: [{ id: "active", connection: create(ConnectionSchema, { id: "active", outbound: "route" }) }],
        });
        await delay(500, signal);
        yield create(ConnectionEventsSchema, event === "reset" ? { reset: true } : {
          events: [{ id: "active", type: ConnectionEventType.CONNECTION_EVENT_CLOSED, closedAt: 1n }],
        });
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const expected = s.getSnapshot();
    expect(expected.loaded.connections).toBe(true);
    expect(s.canInspectReportedOutbound("active", "route", expected)).toBe(true);
    expect(s.canInspectReportedOutbound("active", "Route", expected)).toBe(false);
    expect(s.canInspectReportedOutbound("active", "route", {
      ...expected, connectionGeneration: expected.connectionGeneration - 1,
    })).toBe(false);
    expect(s.canInspectReportedOutbound("active", "route", {
      ...expected, topologyGeneration: expected.topologyGeneration + 1,
    })).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().connections.get("active")?.closedAt).toBe(0n);
    expect(s.canInspectReportedOutbound("active", "route", expected)).toBe(false);
    await expect(s.closeAllConnections().catch(describeError)).resolves.toBe("No active connections remain.");
    s.setInventoryEnabled(true);
    await expect(s.closeAllConnections().catch(describeError)).resolves.toBe("Wait for the connection list to refresh, then try again.");
    expect(closeAllConnections).not.toHaveBeenCalled();
  });
  it("checks pending connection generations and log readiness before a source lookup", async () => {
    vi.useFakeTimers();
    const firstSource = "127.0.0.1:50001";
    const nextSource = "127.0.0.1:50002";
    const connectionFrame = (source: string) => create(ConnectionEventsSchema, {
      reset: true,
      events: [{ id: "active", connection: create(ConnectionSchema, { id: "active", source }) }],
    });
    const s = session(undefined, {
      ...createMockClient(),
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        yield connectionFrame(firstSource);
        await delay(500, signal);
        yield connectionFrame(nextSource);
        await delay(60_000, signal);
      },
      async *subscribeLog(_, options) {
        const signal = options!.signal!;
        await delay(250, signal);
        yield create(LogSchema, { reset: true });
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(200);
    const withoutLogs = s.getSnapshot();
    expect(withoutLogs.serviceActionsReady).toBe(true);
    expect(withoutLogs.loaded.connections).toBe(true);
    expect(withoutLogs.loaded.logs).toBeFalsy();
    expect(s.canSearchLogSource("active", firstSource, withoutLogs)).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    const beforeReset = s.getSnapshot();
    expect(beforeReset.loaded.logs).toBe(true);
    expect(s.canSearchLogSource("active", firstSource, beforeReset)).toBe(true);
    expect(s.canSearchLogSource("active", nextSource, beforeReset)).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(s.getSnapshot().connections.get("active")?.source).toBe(firstSource);
    expect(s.getSnapshot().connectionGeneration).toBe(beforeReset.connectionGeneration);
    expect(s.canSearchLogSource("active", firstSource, beforeReset)).toBe(false);
    expect(s.canSearchLogSource("active", nextSource, beforeReset)).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    const afterReset = s.getSnapshot();
    expect(afterReset.connectionGeneration).toBe(beforeReset.connectionGeneration + 1);
    expect(s.canSearchLogSource("active", firstSource, afterReset)).toBe(false);
    expect(s.canSearchLogSource("active", nextSource, afterReset)).toBe(true);
  });
  it("keeps published connection maps and rows immutable across a forced flush", async () => {
    vi.useFakeTimers();
    const closeAllConnections = vi.fn().mockResolvedValue(create(EmptySchema));
    const newRow = (id: string) => ({
      id, connection: create(ConnectionSchema, { id, outbound: "route", uplinkTotal: 10n }),
    });
    const updated = (id: string, uplinkDelta: bigint) =>
      create(ConnectionEventsSchema, {
        events: [{ id, type: ConnectionEventType.CONNECTION_EVENT_UPDATE, uplinkDelta }],
      });
    const closed = (id: string, closedAt: bigint) =>
      create(ConnectionEventsSchema, {
        events: [{ id, type: ConnectionEventType.CONNECTION_EVENT_CLOSED, closedAt }],
      });
    const s = session(undefined, {
      ...createMockClient(),
      closeAllConnections,
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        yield create(ConnectionEventsSchema, { reset: true, events: [newRow("first")] });
        await delay(500, signal);
        yield updated("first", 4n);
        yield closed("first", 1n);
        yield create(ConnectionEventsSchema, { events: [newRow("second")] });
        await delay(20, signal);
        yield updated("second", 7n);
        yield closed("second", 2n);
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const firstSnapshot = s.getSnapshot();
    const firstRow = firstSnapshot.connections.get("first");
    expect(firstRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
    expect(s.canInspectReportedOutbound("first", "route", firstSnapshot)).toBe(true);

    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().connections).toBe(firstSnapshot.connections);
    expect(firstSnapshot.connections.get("first")).toBe(firstRow);
    expect(firstRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
    expect(firstSnapshot.connections.has("second")).toBe(false);
    expect(s.canInspectReportedOutbound("first", "route", firstSnapshot)).toBe(false);

    s.clearLogs();
    const flushed = s.getSnapshot();
    const closedFirst = flushed.connections.get("first");
    const secondRow = flushed.connections.get("second");
    expect(flushed.connections).not.toBe(firstSnapshot.connections);
    expect(closedFirst).toMatchObject({ closedAt: 1n, uplinkTotal: 14n });
    expect(secondRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
    expect(s.canInspectReportedOutbound("second", "route", flushed)).toBe(true);

    await vi.advanceTimersByTimeAsync(20);
    expect(s.getSnapshot().connections).toBe(flushed.connections);
    expect(flushed.connections.get("second")).toBe(secondRow);
    expect(secondRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
    expect(s.canInspectReportedOutbound("second", "route", flushed)).toBe(false);
    await expect(s.closeAllConnections().catch(describeError)).resolves.toBe("No active connections remain.");
    expect(closeAllConnections).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    const final = s.getSnapshot().connections;
    expect(final).not.toBe(flushed.connections);
    expect(final.get("first")).toBe(closedFirst);
    expect(final.get("second")).toMatchObject({ closedAt: 2n, uplinkTotal: 17n });
    expect(firstSnapshot.connections.get("first")).toBe(firstRow);
    expect(flushed.connections.get("second")).toBe(secondRow);
    expect(firstRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
    expect(secondRow).toMatchObject({ closedAt: 0n, uplinkTotal: 10n });
  });
  it("closes only selected active IDs in order and reports partial acknowledgements", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const closeConnection = vi.fn<typeof client.closeConnection>(async ({ id }, options) => {
      if (id === "rejected") throw new ConnectError("private-error-detail", Code.PermissionDenied);
      await delay(200, options!.signal!);
      return create(EmptySchema);
    });
    const closeAllConnections = vi.fn(client.closeAllConnections);
    const ids = ["first", "closing", "rejected", "unsent"];
    const s = session(undefined, {
      ...client, closeConnection, closeAllConnections,
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        yield create(ConnectionEventsSchema, {
          reset: true,
          events: ids.map((id) => ({ id, connection: create(ConnectionSchema, { id }) })),
        });
        await delay(500, signal);
        yield create(ConnectionEventsSchema, {
          events: [
            { id: "closing", type: ConnectionEventType.CONNECTION_EVENT_CLOSED, closedAt: 1n },
            { id: "new-match", connection: create(ConnectionSchema, { id: "new-match" }) },
          ],
        });
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(400);
    const batch = s.closeConnectionBatch({ ...s.getSnapshot(), ids });
    expect(closeConnection.mock.calls.map(([request]) => request.id)).toEqual(["first"]);
    await vi.advanceTimersByTimeAsync(250);
    await expect(batch).resolves.toEqual({
      acknowledged: 1, skipped: 1, unacknowledged: 1, unsent: 1,
      error: "This instance denied access. Check its access policy.",
    });
    expect(closeConnection.mock.calls.map(([request]) => request.id)).toEqual(["first", "rejected"]);
    expect(closeAllConnections).not.toHaveBeenCalled();
    expect(s.getSnapshot().connections.get("first")?.closedAt).toBe(0n);
    expect(s.getSnapshot().connections.has("new-match")).toBe(true);
  });
  it.each(["caller cancellation", "disconnect", "connection reset", "detail slot change"])("cancels a pending request on %s", async (stop) => {
    vi.useFakeTimers();
    const client = createMockClient();
    const closeConnection = vi.fn<typeof client.closeConnection>(async (_, options) => {
      await delay(10_000, options!.signal!);
      return create(EmptySchema);
    });
    const ids = ["first", "second"];
    const s = session(undefined, {
      ...client, closeConnection,
      async *subscribeConnections(_, options) {
        const signal = options!.signal!;
        const snapshot = create(ConnectionEventsSchema, {
          reset: true,
          events: ids.map((id) => ({ id, connection: create(ConnectionSchema, { id }) })),
        });
        yield snapshot;
        if (stop === "connection reset") {
          await delay(500, signal);
          yield snapshot;
        }
        await delay(60_000, signal);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(400);
    const selection = { ...s.getSnapshot(), ids };
    const caller = new AbortController();
    const result = s.closeConnectionBatch(selection, caller.signal);
    expect(closeConnection).toHaveBeenCalledTimes(1);
    if (stop === "caller cancellation") caller.abort();
    else if (stop === "disconnect") s.disconnect();
    else if (stop === "detail slot change") s.setDetailChannel("clashMode");
    else await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject({ acknowledged: 0, unacknowledged: 1, unsent: 1 });
    expect(closeConnection.mock.calls[0][1]?.signal?.aborted).toBe(true);
    if (stop === "connection reset") {
      expect(s.getSnapshot().connectionGeneration).toBe(selection.connectionGeneration);
      await expect(s.closeConnectionBatch(selection)).resolves.toMatchObject({ unsent: 2 });
    }
    expect(closeConnection).toHaveBeenCalledTimes(1);
  });
  it("rechecks API compatibility after an outage and stops incompatible streams", async () => {
    vi.useFakeTimers();
    const control = new MockControl();
    const client = createMockClient(control);
    let apiVersion = 4;
    const getVersion = vi.fn(async () => ({
      ...(await client.getVersion({})),
      apiVersion,
    }));
    const s = session(control, { ...client, getVersion });
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    control.setOffline(true);
    await vi.advanceTimersByTimeAsync(1000);
    apiVersion = 5;
    control.setOffline(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(getVersion.mock.calls.length).toBeGreaterThan(1);
    expect(s.getSnapshot().phase).toBe("error");
    expect(s.getSnapshot().error).toContain("Unsupported API");
    expect(s.signal?.aborted).toBe(true);
  });
  it("marks a primary GetVersion authentication failure without retrying", async () => {
    vi.useFakeTimers();
    const client = createMockClient(),
      getVersion = vi
        .fn()
        .mockRejectedValue(new ConnectError("secret", Code.Unauthenticated));
    const s = session(undefined, { ...client, getVersion }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(10000);
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot()).toMatchObject({ phase: "error", authenticationFailed: true });
    expect(s.getSnapshot().error).not.toContain("secret");
    expect(s.getSnapshot().notifications.filter((entry) => entry.source === "local" && entry.kind === "apiConnection"))
      .toMatchObject([{ count: 1 }]);
  });
  it("keeps a groups subscription rejection scoped when GetVersion accepts the credential", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const s = session(undefined, {
      ...client,
      async *subscribeGroups() {
        yield create(GroupsSchema);
        throw new ConnectError("Authentication rejected", Code.Unauthenticated);
      },
    }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(1500);
    expect(s.getSnapshot()).toMatchObject({ phase: "connected", loaded: { status: true } });
    expect(s.getSnapshot().authenticationFailed).toBeFalsy();
    expect(s.getSnapshot().streamErrors.groups).toBeTruthy();
  });
  it.each([
    ["succeeds", undefined],
    ["is forbidden", Code.PermissionDenied],
    ["is temporarily unavailable", Code.Unavailable],
    ["rejects the credential", Code.Unauthenticated],
  ] as const)("reports secondary failures before their shared confirmation %s", async (_, result) => {
    vi.useFakeTimers();
    const client = createMockClient();
    const denied = new ConnectError("secondary RPC private text", Code.Unauthenticated);
    const getVersion = vi.fn(client.getVersion);
    const closeConnection = vi.fn(client.closeConnection).mockRejectedValue(denied);
    const startSTUNTest = vi.fn<typeof client.startSTUNTest>(() => { throw denied; });
    const subscribeUSBIPServerStatus = vi.fn<typeof client.subscribeUSBIPServerStatus>(() => { throw denied; });
    const s = session(undefined, { ...client, getVersion, closeConnection, startSTUNTest, subscribeUSBIPServerStatus }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);

    let finishConfirmation!: () => void;
    const pending = new Promise<Version>((resolve, reject) => {
      finishConfirmation = () => {
        if (result === undefined) resolve(create(VersionSchema, { version: "1.14.0", apiVersion: 4 }));
        else reject(new ConnectError("primary RPC private text", result));
      };
    });
    getVersion.mockClear().mockImplementationOnce(() => pending);
    await Promise.all([
      expect(s.closeConnection("active")).rejects.toMatchObject({ code: Code.Unauthenticated }),
      expect(s.runSTUN({}, new AbortController().signal, vi.fn())).rejects.toMatchObject({ code: Code.Unauthenticated }),
    ]);
    s.setDetailChannel("usbip");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot()).toMatchObject({
      phase: "connected",
      loaded: { status: true },
      capabilities: { stun: { status: "error", code: Code.Unauthenticated } },
    });
    expect(s.getSnapshot().streamErrors.usbip).toBeTruthy();
    expect(s.getSnapshot().streamErrors.usbip).not.toContain("secondary RPC private text");
    expect(s.getSnapshot().authenticationFailed).toBeFalsy();
    expect(getVersion).toHaveBeenCalledTimes(1);

    finishConfirmation();
    await vi.advanceTimersByTimeAsync(1500);
    expect(Boolean(s.getSnapshot().authenticationFailed)).toBe(result === Code.Unauthenticated);
    if (result !== Code.Unauthenticated) {
      expect(s.getSnapshot().phase).toBe("connected");
      expect(s.getSnapshot().streamErrors.usbip).toBeTruthy();
    }
    expect(getVersion).toHaveBeenCalledTimes(1);
    expect(closeConnection).toHaveBeenCalledTimes(1);
    expect(startSTUNTest).toHaveBeenCalledTimes(1);
    expect(subscribeUSBIPServerStatus).toHaveBeenCalledTimes(1);
  });
  it("reuses pending mandatory GetVersion during a notifications rejection", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    let rejectVersion!: (error: ConnectError) => void;
    const pending = new Promise<Version>((_, reject) => { rejectVersion = reject; });
    const getVersion = vi.fn(client.getVersion)
      .mockImplementationOnce(client.getVersion)
      .mockImplementationOnce(() => pending);
    const s = session(undefined, {
      ...client,
      getVersion,
      subscribeNotifications() {
        throw new ConnectError("notification RPC private text", Code.Unauthenticated);
      },
    }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(getVersion).toHaveBeenCalledTimes(2);
    s.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().streamErrors.notifications).toBeTruthy();
    expect(s.getSnapshot().authenticationFailed).toBeFalsy();
    expect(getVersion).toHaveBeenCalledTimes(2);

    rejectVersion(new ConnectError("primary RPC private text", Code.Unauthenticated));
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot()).toMatchObject({ phase: "error", authenticationFailed: true });
    expect(s.getSnapshot().notifications.filter((entry) => entry.source === "local" && entry.kind === "apiConnection"))
      .toMatchObject([{ count: 1 }]);
    expect(getVersion).toHaveBeenCalledTimes(2);
  });
  it("immediately confirms a notifications rejection when IDLE cancels its pending validation", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    let finishLegacyVersion!: (version: Version) => void;
    const legacyVersion = new Promise<Version>((resolve) => { finishLegacyVersion = resolve; });
    let stopService!: () => void;
    const waitForIdle = new Promise<void>((resolve) => { stopService = resolve; });
    const getVersion = vi.fn(client.getVersion)
      .mockImplementationOnce(client.getVersion)
      .mockImplementationOnce(() => legacyVersion)
      .mockRejectedValueOnce(new ConnectError("fallback rejected", Code.Unauthenticated));
    const s = session(undefined, {
      ...client,
      getVersion,
      async *subscribeServiceStatus(_, options) {
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await waitForIdle;
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.IDLE });
        await delay(60_000, options!.signal!);
      },
      subscribeNotifications() {
        throw new ConnectError("notification RPC rejected", Code.Unauthenticated);
      },
    }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(getVersion).toHaveBeenCalledTimes(2);
    const currentSignal = s.signal;
    const legacySignal = getVersion.mock.calls[1][1]?.signal;
    expect(legacySignal).not.toBe(currentSignal);
    expect(legacySignal?.aborted).toBe(false);

    s.setDetailChannel("notifications");
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot().streamErrors.notifications).toBeTruthy();
    expect(s.getSnapshot().authenticationFailed).toBeFalsy();
    expect(getVersion).toHaveBeenCalledTimes(2);

    stopService();
    await vi.advanceTimersByTimeAsync(0);
    expect(legacySignal?.aborted).toBe(true);
    expect(s.signal).toBe(currentSignal);
    expect(currentSignal?.aborted).toBe(false);
    expect(getVersion).toHaveBeenCalledTimes(3);
    expect(getVersion.mock.calls[2][1]?.signal).toBe(currentSignal);
    expect(s.getSnapshot()).toMatchObject({ service: { status: ServiceStatus_Type.IDLE }, authenticationFailed: true });

    finishLegacyVersion(create(VersionSchema, { version: "1.14.1", apiVersion: 4 }));
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot()).toMatchObject({ version: { version: "1.14.0" }, authenticationFailed: true });
    expect(getVersion).toHaveBeenCalledTimes(3);
  });
  it("ignores late confirmation of rejected credentials after reconnecting", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const getVersion = vi.fn(client.getVersion);
    const denied = new ConnectError("Authentication rejected", Code.Unauthenticated);
    const closeConnection = vi.fn(client.closeConnection).mockRejectedValueOnce(denied);
    const s = session(undefined, { ...client, getVersion, closeConnection }, defaultProfile);
    s.connect();
    await vi.advanceTimersByTimeAsync(500);

    let rejectOldVersion!: (error: ConnectError) => void;
    const pending = new Promise<Version>((_, reject) => { rejectOldVersion = reject; });
    getVersion.mockClear().mockImplementationOnce(() => pending);
    await expect(s.closeConnection("active")).rejects.toMatchObject({ code: Code.Unauthenticated });
    await vi.advanceTimersByTimeAsync(100);
    expect(getVersion).toHaveBeenCalledTimes(1);
    const oldSignal = getVersion.mock.calls[0][1]?.signal;
    expect(oldSignal?.aborted).toBe(false);

    s.connect();
    await vi.advanceTimersByTimeAsync(500);
    expect(oldSignal?.aborted).toBe(true);
    rejectOldVersion(denied);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.getSnapshot()).toMatchObject({ phase: "connected", version: { version: "1.14.0", apiVersion: 4 } });
    expect(s.getSnapshot().authenticationFailed).toBeFalsy();
  });
  it("ignores late responses from a canceled handshake", async () => {
    vi.useFakeTimers();
    let release!: (v: ReturnType<typeof create<typeof VersionSchema>>) => void;
    const client = createMockClient(),
      s = session(undefined, {
        ...client,
        getVersion: () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      });
    s.connect();
    s.disconnect();
    release(create(VersionSchema, { version: "1.14.0", apiVersion: 4 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.getSnapshot().version).toBeUndefined();
    expect(s.getSnapshot().phase).toBe("disconnected");
  });
  it("times out node changes when the server never confirms them", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const s = session(undefined, {
      ...client,
      async *subscribeGroups(_, options) {
        yield create(GroupsSchema);
        await delay(100000, options!.signal!);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const failure = expect(
      s.selectOutbound("Primary route", "Singapore 01"),
    ).rejects.toMatchObject({ code: Code.DeadlineExceeded });
    await vi.advanceTimersByTimeAsync(9000);
    await failure;
  });

  it("paces native latency batches and cancels queued probes on disconnect", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const uRLTest = vi.fn(client.uRLTest);
    const s = new InstanceSession(
      { ...client, uRLTest },
      { ...mockProfile, mode: "native" },
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const tags = Array.from({ length: 21 }, (_, index) => `node-${index}`);
    const waves = [tags.slice(0, 10), tags.slice(10, 20), tags.slice(20)].map(
      (tags) => ({ tags, windows: 1 }),
    );
    const running = s.testLatencies(waves);
    const canceled = expect(running).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(s.testLatencies(waves)).toBe(running);
    expect(s.getSnapshot().testingLatencies).toBe(true);
    await vi.advanceTimersByTimeAsync(15_499);
    expect(uRLTest).toHaveBeenCalledTimes(10);
    await vi.advanceTimersByTimeAsync(1);
    expect(uRLTest).toHaveBeenCalledTimes(20);
    s.disconnect();
    await canceled;
    await vi.advanceTimersByTimeAsync(15_250);
    expect(uRLTest).toHaveBeenCalledTimes(20);
    expect(s.getSnapshot().testingLatencies).toBeUndefined();
  });

  it("keeps manual tests responsive while guarding bulk dispatch", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const uRLTest = vi.fn<typeof client.uRLTest>(async (_, options) => {
      await delay(250, options!.signal!);
      return create(EmptySchema);
    }).mockRejectedValueOnce(
      new ConnectError("Response unavailable", Code.Unavailable),
    );
    const s = new InstanceSession(
      { ...client, uRLTest },
      { ...mockProfile, mode: "native" },
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    await expect(s.testLatency("Direct", 1)).rejects.toMatchObject({
      code: Code.Unavailable,
    });
    expect(s.getSnapshot().testingManualLatencies).toEqual(new Set(["Direct"]));
    await expect(s.testLatencies([{ tags: ["Primary route"], windows: 1 }]))
      .rejects.toMatchObject({ code: Code.Canceled });
    const second = s.testLatency("London 01", 1);
    await vi.advanceTimersByTimeAsync(250);
    await second;
    expect(s.getSnapshot().testingManualLatencies).toEqual(new Set(["Direct", "London 01"]));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(s.getSnapshot().testingManualLatencies).toEqual(new Set(["London 01"]));
    await vi.advanceTimersByTimeAsync(250);
    expect(s.getSnapshot().testingManualLatencies).toBeUndefined();
    uRLTest.mockRejectedValueOnce(new ConnectError("Missing group", Code.NotFound));
    await expect(s.testLatency("Missing group", 10)).rejects.toMatchObject({
      code: Code.NotFound,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.getSnapshot().testingManualLatencies).toBeUndefined();
  });

  it.each(["groups", "outbounds"] as const)("releases a manual native probe when %s emits fresh history", async (source) => {
    vi.useFakeTimers();
    const client = createMockClient();
    const uRLTest = vi.fn(client.uRLTest);
    const s = new InstanceSession({ ...client, uRLTest }, { ...mockProfile, mode: "native" });
    sessions.push(s);
    if (source === "outbounds") s.setDetailChannel("outbounds");
    s.connect();
    await vi.advanceTimersByTimeAsync(300);

    const tag = "Direct";
    const first = s.testLatency(tag, 3, source);
    await vi.advanceTimersByTimeAsync(250);
    await first;
    expect(s.getSnapshot().testingManualLatencies).toEqual(new Set([tag]));
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.getSnapshot().testingManualLatencies).toBeUndefined();

    const second = s.testLatency(tag, 3, source);
    expect(uRLTest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    await second;
  });

  it("keeps the running wave's cooldown across group stream recovery", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const uRLTest = vi.fn(client.uRLTest);
    let attempts = 0;
    const s = new InstanceSession(
      {
        ...client,
        uRLTest,
        async *subscribeGroups(_, options) {
          yield create(GroupsSchema);
          if (++attempts === 1) {
            await delay(1000, options!.signal!);
            throw new ConnectError("Groups interrupted", Code.Unavailable);
          }
          await delay(30_000, options!.signal!);
        },
      },
      { ...mockProfile, mode: "native" },
    );
    sessions.push(s);
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const canceled = expect(
      s.testLatencies([
        { tags: ["Primary route"], windows: 1 },
        { tags: ["Auto route"], windows: 1 },
      ]),
    ).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.getSnapshot().streamErrors.groups).toBeUndefined();
    expect(s.getSnapshot().testingLatencies).toBe(true);
    await vi.advanceTimersByTimeAsync(12_500);
    await canceled;
    expect(uRLTest).toHaveBeenCalledTimes(1);
    expect(s.getSnapshot().testingLatencies).toBeUndefined();
  });

  it("stops queued latency probes when the instance denies access", async () => {
    vi.useFakeTimers();
    const uRLTest = vi.fn().mockRejectedValue(new ConnectError("Denied", Code.PermissionDenied));
    const s = session(undefined, { ...createMockClient(), uRLTest });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    await expect(s.testLatencies([
      { tags: ["Primary route"], windows: 1 },
      { tags: ["Auto route"], windows: 1 },
    ])).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(uRLTest).toHaveBeenCalledTimes(1);
  });

  it.each([
    { history: 1n, update: "none", calls: 2 },
    { history: 1n, update: "latency", calls: 1 },
    { history: 1n, update: "members", calls: 1 },
    { history: 1n, update: "mixed", calls: 2 },
    { history: 1n, update: "mixed-latency", calls: 1 },
    { history: 0n, update: "none", calls: 1 },
  ])(
    "makes $calls automatic group requests with history $history and update $update",
    async ({ history, update, calls }) => {
      vi.useFakeTimers();
      const client = createMockClient();
      const uRLTest = vi.fn(client.uRLTest);
      const groups = (urlTestDelay: number, extra?: string) =>
        create(GroupsSchema, {
          group: [
            {
              tag: "Auto route",
              type: "urltest",
              items: [
                { tag: "London 01", urlTestTime: history, urlTestDelay },
                ...(extra ? [{ tag: extra }] : []),
              ],
            },
          ],
        });
      const s = new InstanceSession(
        {
          ...client,
          uRLTest,
          async *subscribeGroups(_, options) {
            const mixed = update.startsWith("mixed");
            yield groups(
              history ? 20 : 0,
              mixed ? "Tokyo 01" : update === "members" ? "London 01" : undefined,
            );
            if (update.endsWith("latency") || update === "members") {
              await delay(1000, options!.signal!);
              yield groups(
                update === "members" ? 20 : 21,
                mixed || update === "members" ? "Tokyo 01" : undefined,
              );
            }
            await delay(60_000, options!.signal!);
          },
        },
        { ...mockProfile, mode: "native" },
      );
      sessions.push(s);
      s.connect();
      await vi.advanceTimersByTimeAsync(300);
      const waves = [{ tags: ["Auto route"], windows: 1 }];
      if (update === "members") waves.push({ tags: ["Auto route"], windows: 1 });
      const run = s.testLatencies(waves);
      const outcome = update === "members"
        ? expect(run).rejects.toMatchObject({ code: Code.Canceled })
        : run;
      await vi.advanceTimersByTimeAsync(32_000);
      await outcome;
      expect(uRLTest).toHaveBeenCalledTimes(calls);
    },
  );

  it("refreshes groups and cancels a manual probe after the service restarts", async () => {
    vi.useFakeTimers();
    let groupsStreams = 0;
    const groups = (tag: string) => create(GroupsSchema, { group: [{ tag }] });
    const client = createMockClient();
    const s = session(undefined, {
      ...client,
      async *subscribeServiceStatus(_, options) {
        const signal = options!.signal!;
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await delay(2000, signal);
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STOPPING });
        await delay(100, signal);
        yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
        await delay(60_000, signal);
      },
      async *subscribeGroups(_, options) {
        const signal = options!.signal!;
        if (++groupsStreams === 1) {
          yield groups("old");
          await delay(1000, signal);
        }
        yield groups("fresh");
        await delay(60_000, signal);
      },
      uRLTest: async (_, options) => {
        await delay(10_000, options!.signal!);
        return client.uRLTest({}, options);
      },
    });
    s.connect();
    await vi.advanceTimersByTimeAsync(300);
    const canceled = expect(s.testLatency("old", 1)).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(2000);
    await canceled;
    expect(groupsStreams).toBe(2);
    expect(s.getSnapshot().groups?.map(({ tag }) => tag)).toEqual(["fresh"]);
  });
});

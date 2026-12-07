import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { GrpcWebResponseLimitError, limitGrpcWebResponse, TAILSCALE_STATUS_FRAME_LIMIT } from "@/api/bounded-grpc-web";
import { safeNativeText } from "@/api/notifications";
import { TAILSCALE_PEER_LIMIT, tailscaleEndpoints, TailscaleTopologyPrivacy } from "@/api/tailscale";
import { TailscaleEndpointStatusSchema, TailscalePeerSchema } from "@/proto/daemon/started_service_pb";

const redact = (value: string) => value;

it("keeps label preparation within two decode steps and preserves the original safe display", () => {
  const literal = "fleet+notes";
  const once = encodeURIComponent(literal);
  const twice = encodeURIComponent(once);
  const threeTimes = encodeURIComponent(twice);
  const check = vi.fn(redact);
  const prepare = vi.fn(redact);
  expect(safeNativeText(threeTimes, check, 160, prepare)).toBe(threeTimes);
  expect(prepare.mock.calls).toEqual([[threeTimes], [twice], [once]]);
  expect(check).not.toHaveBeenCalledWith(literal);
  check.mockClear();
  expect(safeNativeText("fleet+%6Eotes", check, 160)).toBe("fleet+%6Eotes");
  expect(check).toHaveBeenCalledWith(literal);
});

it("projects only safe self and grouped peer labels, online flags and the exact reported exit match", () => {
  const endpoint = create(TailscaleEndpointStatusSchema, {
    endpointTag: "fixture", backendState: "Running", stateText: "internal status message",
    authURL: "https://login.invalid/?state=%2572eflected-label",
    networkName: "hidden-network.invalid", magicDNSSuffix: "hidden-suffix.invalid",
    certDomains: ["certificate-name.invalid"],
    self: { hostName: "office-desk", dnsName: "office-desk.hidden-suffix.invalid", stableID: "native-self", online: true },
    userGroups: [{
      userID: 9726n, loginName: "private-owner@example.invalid", displayName: "Private Display",
      profilePicURL: "https://avatar.invalid/sensitive-path",
      peers: [
        { hostName: "remote-cabinet", stableID: "native-exit", dnsName: "remote-cabinet.hidden-suffix.invalid", online: true },
        { hostName: "old-tablet", stableID: "native-tablet", tailscaleIPs: ["100.64.0.27"] },
        { hostName: "box-native-tablet", stableID: "native-reflection" },
        { hostName: "reflected-label" },
        { hostName: "private-owner" },
        { hostName: "certificate-name" },
        { hostName: "hidden-suffix" },
        { hostName: "hidden-network" },
        { hostName: "sensitive-path" },
        { hostName: "key-tskey-auth-synthetic" },
        { hostName: "host-100-64-0-27" },
      ],
    }],
    exitNode: { stableID: "native-exit", tailscaleIPs: ["100.64.0.28"] },
  });
  const otherEndpoint = create(TailscaleEndpointStatusSchema, { backendState: "internal-state-breadcrumb" });
  endpoint.userGroups[0].peers.push(create(TailscalePeerSchema, { hostName: "internal-state-breadcrumb" }));
  expect(tailscaleEndpoints([endpoint, otherEndpoint], redact)).toEqual([{
    tag: "fixture", state: "Running", topology: {
      self: { name: "office-desk", online: true },
      groups: [{ number: 1, peers: [
        { number: 1, name: "remote-cabinet", online: true },
        { number: 2, name: "old-tablet", online: false },
        ...Array.from({ length: 10 }, (_, index) => ({ number: index + 3, online: false })),
      ] }],
      exit: { name: "remote-cabinet" },
      limited: false,
    },
  }, { tag: "", state: "Unknown" }]);
  endpoint.backendState = "NeedsLogin";
  expect(tailscaleEndpoints([endpoint], redact)).toEqual([{ tag: "fixture", state: "NeedsLogin" }]);
});

it("retains observed privacy across frames and withholds the corresponding compatibility alias", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const previous = create(TailscaleEndpointStatusSchema, {
    backendState: "Stopped", self: { stableID: "synthetic-former-node" },
  });
  const current = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", userGroups: [{ peers: [
      { hostName: "synthetic-former-node", stableID: "native-replacement" },
      { hostName: "ſynthetic-former-node", stableID: "native-canonical-variant" },
    ] }],
  });
  tailscaleEndpoints([previous], redact, undefined, privacy);
  const currentNames = () => tailscaleEndpoints([current], redact, undefined, privacy)[0].topology?.groups[0].peers.map(({ name }) => name);
  expect(currentNames()).toEqual([undefined, undefined]);
  privacy.clear();
  expect(currentNames()).toEqual(["synthetic-former-node", undefined]);
});

it("redacts endpoint tags reflecting current or previous private identity while keeping ordinary tags and status", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const longID = `synthetic-node-${"p".repeat(90)}`;
  const previous = create(TailscaleEndpointStatusSchema, {
    backendState: "NeedsLogin", authURL: "https://login.invalid/?state=%2573ynthetic-prompt",
    self: { stableID: longID, tailscaleIPs: ["100.64.5.19", "fd7a:115c:a1e0::22"] },
    userGroups: [{ userID: 1n, loginName: "synthetic-owner@example.invalid", peers: [{ stableID: "x-y" }] }],
  });
  const reflectedTags = [longID, "case-SYNTHETIC-OWNER", "prefix-synthetic-prompt", "lan 100.64.5.19", "[fd7a:115c:a1e0::22]", "box-yield"];
  const current = reflectedTags.map((endpointTag) => create(TailscaleEndpointStatusSchema, { endpointTag, backendState: "Running" }));
  const ordinary = create(TailscaleEndpointStatusSchema, {
    endpointTag: "edge-1", backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  });
  const hidden = reflectedTags.map(() => ({ tag: "[redacted]", state: "Running" }));
  expect(tailscaleEndpoints([previous, ...current, ordinary], redact, undefined, privacy).slice(1)).toEqual([
    ...hidden, { tag: "edge-1", state: "Running", unreadFileCount: 1 },
  ]);
  ordinary.unreadFileCount = 2;
  expect(tailscaleEndpoints(current, redact, undefined, privacy)).toEqual(hidden);
  expect(tailscaleEndpoints([ordinary], redact, undefined, privacy)).toEqual([
    { tag: "edge-1", state: "Running", unreadFileCount: 2 },
  ]);
});

it("withholds current and retained Unicode identity aliases without hiding unrelated Unicode tags", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const previous = create(TailscaleEndpointStatusSchema, {
    backendState: "Stopped", userGroups: [{ displayName: "研发组 Café" }],
  });
  tailscaleEndpoints([previous], redact, undefined, privacy);

  const tags = ["东区研发组终端", "CAFE\u0301", "保密网络", "普通节点"];
  const endpoints = tags.map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  }));
  endpoints[2].networkName = "保密网络";
  const register = vi.fn(() => 71);
  const expected = [
    ...tags.slice(0, 3).map(() => ({ tag: "[redacted]", state: "Running" })),
    { tag: "普通节点", state: "Running", unreadFileCount: 1, taildropReadTarget: 71 },
  ];
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual(expected);
  endpoints[2].networkName = "";
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual(expected);
  expect(register.mock.calls).toEqual([["普通节点", 1], ["普通节点", 1]]);
});

it("withholds reflected Unicode symbols and exact punctuation-only identities", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const previous = create(TailscaleEndpointStatusSchema, {
    backendState: "Stopped", userGroups: [{ displayName: "🧩" }, { displayName: "！？" }],
  });
  tailscaleEndpoints([previous], redact, undefined, privacy);

  const tags = ["东区🧩终端", "★", "!?", "普通节点!?"];
  const endpoints = tags.map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  }));
  endpoints[1].networkName = "★";
  const register = vi.fn(() => 71);
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual([
    ...tags.slice(0, 3).map(() => ({ tag: "[redacted]", state: "Running" })),
    { tag: "普通节点!?", state: "Running", unreadFileCount: 1, taildropReadTarget: 71 },
  ]);
  expect(register.mock.calls).toEqual([["普通节点!?", 1]]);
});

it("masks retained identity, credential and URL markers split by ANSI at the second decode", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const previous = create(TailscaleEndpointStatusSchema, {
    backendState: "Stopped", self: { stableID: "fixture-sensitive-identity" },
  });
  tailscaleEndpoints([previous], redact, undefined, privacy);

  const wrap = (value: string) => encodeURIComponent(encodeURIComponent(value));
  const privateTags = [
    wrap("room-fixture-sensitive-\u001b[31midentity\u001b[0m-backup"),
    wrap("author\u001b[31mization\u001b[0m: placeholder"),
    wrap("https\u001b[31m:\u001b[0m/\u001b[31m/\u001b[0mfixture.invalid"),
  ];
  const ordinaryTag = wrap("room-fixture-inventory-\u001b[31mnotes\u001b[0m-backup");
  const endpoints = [...privateTags, ordinaryTag].map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  }));
  const register = vi.fn(() => 17);

  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual([
    ...privateTags.map(() => ({ tag: "[redacted]", state: "Running" })),
    { tag: ordinaryTag, state: "Running", unreadFileCount: 1, taildropReadTarget: 17 },
  ]);
  expect(register.mock.calls).toEqual([[ordinaryTag, 1]]);
});

it("uses generic labels for address-shaped names and for a reported exit sharing the self identity", () => {
  const endpoint = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", self: { hostName: "local-device", stableID: "shared-id" },
    exitNode: { stableID: "shared-id" }, userGroups: [{ peers: [
      { hostName: "livingroom", stableID: "shared-id" },
      { hostName: "fd7a-115c-a1e0-0000-0000-0000-0000-0022", tailscaleIPs: ["fd7a:115c:a1e0::22"] },
      { hostName: "forward-a1b2-3c4d-0-0-0-0-0-55" },
    ] }],
  });
  expect(tailscaleEndpoints([endpoint], redact)[0].topology).toEqual({
    self: { name: "local-device", online: false },
    groups: [{ number: 1, peers: [
      { number: 1, name: "livingroom", online: false },
      { number: 2, online: false }, { number: 3, online: false },
    ] }],
    exit: {}, limited: false,
  });
});

it("withholds compressed and padded IPv6 forms after an address is observed", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const aliases = [
    "fd7a-115c-a1e0--22", "fd7a-115c-a1e0-0022", "cabinet-fd7a-115c-a1e0-0000-0022", "cabinetfd7a-115c-a1e0-22backup",
  ];
  const endpoints = aliases.map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  }));
  const register = vi.fn(() => 41);
  expect(tailscaleEndpoints([endpoints[1]], redact, register, privacy)[0]).toMatchObject({
    tag: aliases[1], taildropReadTarget: 41, unreadFileCount: 2,
  });
  register.mockClear();
  const telemetry = create(TailscaleEndpointStatusSchema, {
    endpointTag: "receiver", backendState: "Running", self: { tailscaleIPs: ["fd7a:115c:a1e0::22"] },
    userGroups: [{ peers: aliases.map((hostName) => ({ hostName })) }],
  });
  const [row, ...masked] = tailscaleEndpoints([telemetry, ...endpoints], redact, register, privacy);
  expect(row.topology?.groups[0].peers).toEqual(aliases.map((_, index) => ({ number: index + 1, online: false })));
  expect(masked).toEqual(aliases.map(() => ({ tag: "[redacted]", state: "Running" })));
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual(masked);
  expect(register).not.toHaveBeenCalled();
});

it("filters complete observed IPv6 aliases attached to both edges of labels", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const aliases = ["edgefd7a-115c-a1e0-0022device", "edgefd7a-115c-a1e0--22device"];
  const similar = "edgefd7a-115c-a1e1-0022device";
  const endpoints = [...aliases, similar].map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 2,
  }));
  const register = vi.fn(() => 73);
  expect(tailscaleEndpoints(endpoints, redact, register, privacy).map(({ tag, taildropReadTarget }) =>
    ({ tag, taildropReadTarget }))).toEqual([...aliases, similar].map((tag) => ({ tag, taildropReadTarget: 73 })));
  register.mockClear();

  const report = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", self: { tailscaleIPs: ["fd7a:115c:a1e0::22"] },
    userGroups: [{ peers: [...aliases, similar].map((hostName) => ({ hostName })) }],
  });
  const expected = [
    ...aliases.map(() => ({ tag: "[redacted]", state: "Running" })),
    { tag: similar, state: "Running", unreadFileCount: 2, taildropReadTarget: 73 },
  ];
  const [row, ...targets] = tailscaleEndpoints([report, ...endpoints], redact, register, privacy);
  expect(row.topology?.groups[0].peers.map(({ name }) => name)).toEqual([undefined, undefined, similar]);
  expect(targets).toEqual(expected);
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual(expected);
  expect(register.mock.calls).toEqual([[similar, 2], [similar, 2]]);
});

it("filters observed dotted and padded IPv4 aliases and ignores invisible separators during privacy checks", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const aliases = [
    "edge100.64.0.27device", "edge100-064-000-027device", "edge100.064.000.027device", "edge100-64-0-27device",
    "edgefd\uFE0F7a-115c-a1e0--22device", "edgefd\u034F7a-115c-a1e0-0022device",
  ];
  const ordinary = ["edge100-064-001-027device", "room 100 64 0 27", "edgefd7a-115c-a1e1--22device"];
  const endpoints = [...aliases, ...ordinary].map((endpointTag) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  }));
  const register = vi.fn(() => 18);
  const hardware = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", self: { tailscaleIPs: ["100.64.0.27", "fd7a:115c:a1e0::22"] },
    userGroups: [{ peers: [{ hostName: aliases[1] }, { hostName: ordinary[0] }] }],
  });
  const expected = [
    ...aliases.map(() => ({ tag: "[redacted]", state: "Running" })),
    ...ordinary.map((tag) => ({ tag, state: "Running", unreadFileCount: 1, taildropReadTarget: 18 })),
  ];
  const [observed, ...targets] = tailscaleEndpoints([hardware, ...endpoints], redact, register, privacy);
  expect(observed.topology?.groups[0].peers.map(({ name }) => name)).toEqual([undefined, ordinary[0]]);
  expect(targets).toEqual(expected);
  expect(tailscaleEndpoints(endpoints, redact, register, privacy)).toEqual(expected);
  expect(register.mock.calls).toEqual([...ordinary, ...ordinary].map((tag) => [tag, 1]));
});

it("only registers exact raw tags with distinct visible names", () => {
  const register = vi.fn(() => 72);
  const endpoint = (endpointTag: string) => create(TailscaleEndpointStatusSchema, {
    endpointTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  });
  const tag = "reading-room";
  const visible = { tag, state: "Running" };
  expect(tailscaleEndpoints([endpoint(tag)], redact, register)).toEqual([
    { ...visible, unreadFileCount: 1, taildropReadTarget: 72 },
  ]);
  register.mockClear();

  expect(tailscaleEndpoints([endpoint(tag), endpoint("reading-\uFE0Froom")], redact, register))
    .toEqual([visible, visible]);
  expect(tailscaleEndpoints([endpoint("reading-\u034Froom")], redact, register)).toEqual([visible]);
  expect(register).not.toHaveBeenCalled();
});

it("skips all label privacy scans for oversized raw tags in an otherwise valid status report", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const allows = vi.spyOn(privacy, "allows");
  const register = vi.fn(() => 42);
  const seed = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", self: { tailscaleIPs: ["2001:db8::22"] },
  });
  const longTag = "abcd_".repeat(1626) + "abc";
  const endpoints = Array.from({ length: 63 }, () => create(TailscaleEndpointStatusSchema, {
    endpointTag: longTag, backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  }));
  const [first, ...withheld] = tailscaleEndpoints([seed, ...endpoints], redact, register, privacy);
  expect(first.state).toBe("Running");
  expect(withheld).toEqual(Array.from({ length: 63 }, () => ({ tag: "[redacted]", state: "Running" })));
  expect(allows).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();

  const ordinary = create(TailscaleEndpointStatusSchema, {
    endpointTag: "border-qa", backendState: "Running", canShareFiles: true, unreadFileCount: 1,
  });
  expect(tailscaleEndpoints([ordinary], redact, register, privacy)).toEqual([
    { tag: "border-qa", state: "Running", unreadFileCount: 1, taildropReadTarget: 42 },
  ]);
  expect(register).toHaveBeenCalledExactlyOnceWith("border-qa", 1);
});

it("preserves an ordinary exact mark target alongside official login and filters the private URL parts", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const login = create(TailscaleEndpointStatusSchema, {
    endpointTag: "login-required", backendState: "NeedsLogin",
    authURL: "https://userinfo-shadow:password-shadow@login.tailscale.com:443/a/path-shadow/../step?auth=%2571uery-shadow#fragment-shadow",
  });
  const aliases = ["userinfo-shadow", "password-shadow", "path-shadow", "query-shadow", "fragment-shadow"];
  const link = create(TailscaleEndpointStatusSchema, {
    endpointTag: "tailscale", backendState: "Running", canShareFiles: true, unreadFileCount: 3,
  });
  const register = vi.fn(() => 42);
  const endpoints = aliases.map((endpointTag) => create(TailscaleEndpointStatusSchema, { endpointTag, backendState: "Running" }));
  expect(tailscaleEndpoints([login, link, ...endpoints], redact, register, privacy).slice(1)).toEqual([
    { tag: "tailscale", state: "Running", unreadFileCount: 3, taildropReadTarget: 42 },
    ...aliases.map(() => ({ tag: "[redacted]", state: "Running" })),
  ]);
  expect(register).toHaveBeenCalledExactlyOnceWith("tailscale", 3);
  register.mockClear();

  login.authURL = "https://login.tailscale.com.lookalike.invalid/a/synthetic";
  const lookalike = create(TailscaleEndpointStatusSchema, { endpointTag: "lookalike", backendState: "Running" });
  expect(tailscaleEndpoints([login, link, lookalike], redact, register, privacy).slice(1)).toEqual([
    { tag: "[redacted]", state: "Running" }, { tag: "[redacted]", state: "Running" },
  ]);
  expect(register).not.toHaveBeenCalled();
});

it("bounds the complete view and only names an unambiguous admitted peer as the reported exit", () => {
  const peers = Array.from({ length: TAILSCALE_PEER_LIMIT }, (_, index) => create(TailscalePeerSchema, {
    hostName: `workstation-${index}`, stableID: `native-peer-${index}`,
  }));
  const endpoint = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", userGroups: [{ peers }, { peers: [{ hostName: "WORKSTATION-0", stableID: "native-omitted" }] }],
    exitNode: { stableID: "native-omitted", hostName: "unmatched-record" },
  });
  const extra = create(TailscaleEndpointStatusSchema, {
    backendState: "Running", userGroups: [{ peers: [{ hostName: "backup-cabinet", stableID: "native-backup" }] }],
  });
  const [first, second] = tailscaleEndpoints([endpoint, extra], redact);
  expect(first.topology?.groups[0].peers).toHaveLength(TAILSCALE_PEER_LIMIT);
  expect(first.topology?.groups[0].peers[0].name).toBeUndefined();
  expect(first.topology).toMatchObject({ exit: {}, limited: true });
  expect(second.topology).toEqual({ groups: [], limited: true });

  endpoint.exitNode = create(TailscalePeerSchema, { stableID: "native-peer-1" });
  endpoint.userGroups[1].peers[0].stableID = "native-peer-1";
  expect(tailscaleEndpoints([endpoint], redact)[0].topology?.exit).toEqual({});
});

it("withdraws topology for the connection after exhausting the observed privacy bounds", () => {
  const privacy = new TailscaleTopologyPrivacy();
  const running = create(TailscaleEndpointStatusSchema, {
    endpointTag: "fixture", backendState: "Running", self: { hostName: "office-desk" },
  });
  const [endpoint] = tailscaleEndpoints([running], redact, undefined, privacy);
  expect(endpoint.topology?.self?.name).toBe("office-desk");
  const oversized = create(TailscaleEndpointStatusSchema, {
    endpointTag: "other", backendState: "Stopped",
    certDomains: Array.from({ length: 8193 }, (_, index) => `private-domain-${index}`),
  });
  const limited = { tag: "[redacted]", state: "Running", topologyLimited: true };
  expect(tailscaleEndpoints([running, oversized], redact, undefined, privacy)).toEqual([
    limited, { tag: "[redacted]", state: "Stopped" },
  ]);
  expect(tailscaleEndpoints([], redact, undefined, privacy)).toEqual([]);
  expect(tailscaleEndpoints([running], redact, undefined, privacy)[0]).toEqual(limited);
  privacy.clear();
  expect(tailscaleEndpoints([running], redact, undefined, privacy)).toEqual([endpoint]);
});

it("rejects oversized Tailscale gRPC-Web envelopes before reading and decoding the payload", async () => {
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(1, TAILSCALE_STATUS_FRAME_LIMIT + 1);
  const canceled = vi.fn();
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(header); },
    cancel: canceled,
  }));
  const bounded = limitGrpcWebResponse("http://127.0.0.1/daemon.StartedService/SubscribeTailscaleStatus", response);
  const failed = bounded.arrayBuffer();
  await expect(failed).rejects.toBeInstanceOf(GrpcWebResponseLimitError);
  await expect(failed).rejects.toMatchObject({ code: Code.ResourceExhausted });
  expect(canceled).toHaveBeenCalledOnce();
});

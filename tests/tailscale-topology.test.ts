import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { limitGrpcWebResponse } from "@/api/bounded-grpc-web";
import { TAILSCALE_PEER_LIMIT, tailscaleEndpoints, TailscaleTopologyPrivacy } from "@/api/tailscale";
import { TailscaleEndpointStatusSchema, TailscalePeerSchema } from "@/proto/daemon/started_service_pb";

const redact = (value: string) => value;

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
    backendState: "Stopped", certDomains: Array.from({ length: 2049 }, (_, index) => `private-domain-${index}`),
  });
  const limited = { tag: "fixture", state: "Running", topologyLimited: true };
  expect(tailscaleEndpoints([running, oversized], redact, undefined, privacy)[0]).toEqual(limited);
  expect(tailscaleEndpoints([], redact, undefined, privacy)).toEqual([]);
  expect(tailscaleEndpoints([running], redact, undefined, privacy)[0]).toEqual(limited);
  privacy.clear();
  expect(tailscaleEndpoints([running], redact, undefined, privacy)).toEqual([endpoint]);
});

it("rejects oversized Tailscale gRPC-Web envelopes before reading and decoding the payload", async () => {
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(1, 256 * 1024 + 1);
  const canceled = vi.fn();
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(header); },
    cancel: canceled,
  }));
  const bounded = limitGrpcWebResponse("http://127.0.0.1/daemon.StartedService/SubscribeTailscaleStatus", response);
  await expect(bounded.arrayBuffer()).rejects.toMatchObject({ code: Code.ResourceExhausted });
  expect(canceled).toHaveBeenCalledOnce();
});

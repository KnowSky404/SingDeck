import { expect, test } from "vitest";
import { isLogSourceEndpoint, logSource, matchesLogSourceAddress } from "@/features/logs/log-source";

test("source lookup accepts only literal IP endpoints with a valid port", () => {
  for (const address of ["127.0.0.1:80", "[2001:db8::1]:65535", "[::ffff:192.0.2.1]:1234"])
    expect(isLogSourceEndpoint(address)).toBe(true);
  for (const address of ["localhost:80", "[redacted]", "127.0.0.1:80\n", "127.0.0.1:65536", "[2001:::1]:80"])
    expect(isLogSourceEndpoint(address)).toBe(false);
});

test("source lookup requires the exact native inbound connection message", () => {
  const address = "[2001:db8::1]:1234";
  const inbound = "[1 0ms] inbound/naive[test]: ";
  for (const tag of ["test", "LAN: mixed", "LAN] mixed"])
    expect(matchesLogSourceAddress(inbound.replace("[test]", `[${tag}]`) + `inbound connection from ${address}`, address)).toBe(true);
  expect(matchesLogSourceAddress(inbound + `[test-user] inbound connection from ${address}`, address)).toBe(true);
  expect(matchesLogSourceAddress(inbound + `[test-user] inbound packet connection from ${address}`, address)).toBe(true);
  expect(matchesLogSourceAddress(inbound + `read error [details]: inbound connection from ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(inbound.replace("[test]", "[ambiguous]: label]") + `inbound connection from ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(inbound + `inbound connection from ${address}0`, address)).toBe(false);
  expect(matchesLogSourceAddress(inbound + `read log: inbound connection from ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(`INFO outbound/direct[test]: inbound connection from ${address}`, address)).toBe(false);
});

test.each(["wireguard", "tailscale", "openconnect", "openvpn"])("matches the reported %s endpoint source and excludes nearby text", (type) => {
  const address = "192.0.2.1:4176";
  const endpoint = `[1 1m2s] endpoint/${type}[test: local]: `;
  expect(matchesLogSourceAddress(`${endpoint}inbound connection from ${address}`, address)).toBe(true);
  expect(matchesLogSourceAddress(`${endpoint}inbound packet connection from ${address}`, address)).toBe(true);
  expect(matchesLogSourceAddress(`${endpoint}inbound connection from ${address}0`, address)).toBe(false);
  expect(matchesLogSourceAddress(`${endpoint}inbound connection to ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(`${endpoint}[test-user] inbound connection from ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(`${endpoint}message: inbound connection from ${address}`, address)).toBe(false);
  expect(matchesLogSourceAddress(`${endpoint}inbound connection from ${address}\n`, address)).toBe(false);
  expect(logSource(`${endpoint}inbound connection from ${address}`)).toBe("other");
});

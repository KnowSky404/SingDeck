import { create } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { connectionMatcher, connectionOutboundChoices, defaultConnectionFilters } from "@/features/connections/filters";
import { translate } from "@/lib/i18n";
import { projectNativeConnectionText } from "@/lib/native-connection-text";
import { ConnectionSchema } from "@/proto/daemon/started_service_pb";

const match = (filters: Parameters<typeof connectionMatcher>[0], query: string) =>
  connectionMatcher(filters, query, (value) => value);

it("intersects native criteria and matches every search word across reported fields", () => {
  const row = create(ConnectionSchema, {
    ipVersion: 6,
    inbound: "Work tunnel",
    outbound: "Office relay",
    network: "tcp",
    protocol: "TLS",
    domain: "example.test",
    rule: "work sites",
    user: "Alice",
    processInfo: {
      processId: 419,
      processPath: "/apps/browser",
      packageNames: ["com.example.browser"],
    },
  });
  const filters = {
    ...defaultConnectionFilters,
    network: "tcp",
    outbound: "Office relay",
    ipVersion: "6",
    inbound: "work TUNNEL",
    protocol: " tls ",
    domain: " Example.Test ",
    rule: " SITES",
    user: "alice",
    process: " 419 ",
  };

  expect(match(filters, "  OFFICE\t example.test  IPv6  com.example.browser ")(row)).toBe(true);
  expect(match(filters, "office missing")(row)).toBe(false);
  expect(match({ ...filters, status: "closed" }, "")(row)).toBe(false);
  expect(match({ ...filters, ipVersion: "4" }, "")(row)).toBe(false);
  expect(match({ ...filters, user: "Bob" }, "")(row)).toBe(false);
});

it("ignores blank criteria and preserves unreported metadata as unknown", () => {
  const row = create(ConnectionSchema, { destination: "[2001:db8::1]:443", processInfo: {} });

  expect(match({ ...defaultConnectionFilters, process: " " }, " \t ")(row)).toBe(true);
  expect(match({ ...defaultConnectionFilters, ipVersion: "6" }, "")(row)).toBe(false);
  expect(match({ ...defaultConnectionFilters, user: "unknown" }, "")(row)).toBe(false);
  expect(match({ ...defaultConnectionFilters, process: "0" }, "")(row)).toBe(false);
  expect(match(defaultConnectionFilters, "ipv6")(row)).toBe(false);
});

it("keeps colliding visible outbound labels distinct using opaque option values", () => {
  const first = " Test relay";
  const second = "Test\u200b relay";
  const reserved = "All outbounds";
  const suffixLike = "Test relay · Outbound [#2]";
  const display = (value: string) => projectNativeConnectionText(value, (text) => text);
  const makeChoices = (entries: [string, number][]) => connectionOutboundChoices(new Map(entries), display, translate("en"));
  const choices = makeChoices([[first, 1], [second, 2], [reserved, 3], [suffixLike, 4]]);
  const chosen = choices.get(second)!;
  expect(chosen).toEqual({ value: "2", label: "Test relay · Outbound [#2]" });
  expect(new Set([...choices.values()].map(({ label }) => label)).size).toBe(4);
  expect(makeChoices([[second, 2]]).get(second)).toEqual(chosen);

  const rows = [...choices.keys()].map((outbound) => create(ConnectionSchema, { outbound }));
  expect(rows.filter(connectionMatcher(defaultConnectionFilters, chosen.label, display, choices))).toEqual([rows[1]]);
  expect(rows.filter(connectionMatcher(defaultConnectionFilters, "Test relay · Outbound [#20]", display, choices))).toEqual([]);
  expect(rows.filter(connectionMatcher({ ...defaultConnectionFilters, outbound: second }, "", display, choices))).toEqual([rows[1]]);
  const note = "change management · ticket [#25]";
  const ordinary = create(ConnectionSchema, { rule: note });
  expect(connectionMatcher(defaultConnectionFilters, note, display, choices)(ordinary)).toBe(true);
  const localized = connectionOutboundChoices(new Map([[second, 2]]), display, translate("zh"));
  expect(rows.filter(connectionMatcher(defaultConnectionFilters, "Test relay · 出站 [#2]", display, localized))).toEqual([rows[1]]);
});

it("matches displayed metadata and process text after projecting protected values", () => {
  const marker = "sample-private-label";
  const row = create(ConnectionSchema, { id: marker, domain: marker, processInfo: { processPath: `/apps/${marker}` } });
  const display = (value: string) => projectNativeConnectionText(value, (text) => text.replaceAll(marker, "[redacted]"));
  expect(connectionMatcher(defaultConnectionFilters, marker, display)(row)).toBe(false);
  expect(connectionMatcher({ ...defaultConnectionFilters, domain: marker }, "", display)(row)).toBe(false);
  expect(connectionMatcher({ ...defaultConnectionFilters, process: marker }, "", display)(row)).toBe(false);
  expect(connectionMatcher({ ...defaultConnectionFilters, domain: "[redacted]", process: "[redacted]" }, "[redacted]", display)(row)).toBe(true);
  expect(row.id).toBe(marker);
});

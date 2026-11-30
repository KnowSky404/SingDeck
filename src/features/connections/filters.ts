import type { Translate } from "@/lib/i18n";
import type { Connection } from "@/proto/daemon/started_service_pb";

export const defaultConnectionFilters = {
  status: "active",
  network: "all",
  outbound: null as string | null,
  ipVersion: "all",
  inbound: "",
  protocol: "",
  domain: "",
  rule: "",
  process: "",
  user: "",
};

export type ConnectionFilters = typeof defaultConnectionFilters;

const metadataFilters = ["inbound", "protocol", "domain", "rule", "user"] as const;
const normalize = (value: string) => value.trim().toLowerCase();
const aliasSuffix = / · (?:Outbound|出站) \[#\d+\]$/iu;
const searchLabel = (value: string) => normalize(value).replace(/\s+/g, " ");

export function connectionOutboundChoices(ordinals: ReadonlyMap<string, number>, displayText: (value: string) => string, t: Translate) {
  const reserved = [t("All outbounds"), t("Selected outbound unavailable")].map(searchLabel);
  return new Map(Array.from(ordinals, ([tag, ordinal]) => {
    const label = displayText(tag) || t("Unknown outbound");
    // Qualify changed and reserved labels even while their counterpart is absent.
    const qualified = label !== tag || reserved.includes(searchLabel(label)) || aliasSuffix.test(label);
    return [tag, {
      value: String(ordinal),
      label: qualified ? t("{label} · Outbound {ordinal}", { label, ordinal: `[#${ordinal}]` }) : label,
    }];
  }));
}

export function hasNarrowingConnectionFilter(filters: ConnectionFilters, search: string) {
  return Boolean(search.trim() || filters.network !== "all" || filters.outbound !== null ||
    filters.ipVersion !== "all" || filters.process.trim() ||
    metadataFilters.some((field) => filters[field].trim()));
}

export function connectionMatcher(
  filters: ConnectionFilters,
  search: string,
  displayText: (value: string) => string,
  outboundChoices?: ReturnType<typeof connectionOutboundChoices>,
) {
  const { status, network, outbound, ipVersion } = filters;
  const metadata = metadataFilters.flatMap((field) => {
    const value = normalize(filters[field]);
    return value ? [[field, value] as const] : [];
  });
  const process = normalize(filters.process);
  const query = searchLabel(search);
  const terms = query.split(" ").filter(Boolean);
  const isAlias = outboundChoices && aliasSuffix.test(query);
  const alias = isAlias
    ? Array.from(outboundChoices).find(([, choice]) => searchLabel(choice.label) === query)?.[0]
    : undefined;
  if (isAlias && alias === undefined) return () => false;
  const displayOutbound = (value: string) => outboundChoices?.get(value)?.label ?? displayText(value);

  return (connection: Connection) => {
    if (
      (status !== "all" &&
        (status === "closed" ? connection.closedAt <= 0n : connection.closedAt !== 0n)) ||
      (network !== "all" && connection.network !== network) ||
      (outbound !== null && connection.outbound !== outbound) ||
      (alias !== undefined && connection.outbound !== alias) ||
      (ipVersion !== "all" && String(connection.ipVersion) !== ipVersion) ||
      !metadata.every(([field, value]) => displayText(connection[field]).toLowerCase().includes(value))
    ) {
      return false;
    }
    if (!process && (alias !== undefined || terms.length === 0)) return true;

    const info = connection.processInfo;
    const processValues = info
      ? [
          info.processPath,
          ...info.packageNames,
          info.processId > 0 ? String(info.processId) : "",
        ].map(displayText)
      : [];
    if (process && !processValues.some((value) => value.toLowerCase().includes(process))) {
      return false;
    }
    if (alias !== undefined || terms.length === 0) return true;

    const searchText = [
      ...[
        connection.id,
        connection.domain,
        connection.destination,
        connection.source,
        connection.inbound,
        connection.inboundType,
        connection.outboundType,
        connection.network,
        connection.protocol,
        connection.rule,
        connection.user,
        ...connection.chainList,
      ].map(displayText),
      displayOutbound(connection.outbound),
      displayOutbound(connection.fromOutbound),
      connection.ipVersion === 4 || connection.ipVersion === 6
        ? `IPv${connection.ipVersion}`
        : "",
      ...processValues,
    ].join("\n").toLowerCase();
    return terms.every((term) => searchText.includes(term));
  };
}

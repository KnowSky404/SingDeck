import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import { runtimeStaleIntervals } from "@/api/runtime";
import { useWorkspace } from "@/app/context";
import { RuntimeChart } from "@/components/runtime-chart";
import { runtimeChartPoints } from "@/components/runtime-chart-data";
import { Choice, EmptyState, Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bytes } from "@/lib/format";
import {
  summarizeTraffic,
  totalBytes,
  trafficDimensions,
  trafficReport,
  trafficShare,
  type TrafficBytes,
  type TrafficDimension,
} from "./analytics";

const rateSeries = [{ key: "down", label: "Download" }, { key: "up", label: "Upload" }] as const;
const formatRate = (value: number) => `${bytes(value)}/s`;
const dimensions = Object.entries(trafficDimensions);
const maxRows = 10;

function DirectionTotals({ totals }: { totals?: TrafficBytes }) {
  const { t } = useWorkspace();
  return (
    <dl className="detail-list">
      <div><dt>{t("Upload")}</dt><dd>{bytes(totals?.uplink)}</dd></div>
      <div><dt>{t("Download")}</dt><dd>{bytes(totals?.downlink)}</dd></div>
    </dl>
  );
}

function saveReport(summary: ReturnType<typeof summarizeTraffic>, format: "csv" | "json") {
  const type = format === "csv" ? "text/csv;charset=utf-8" : "application/json";
  const url = URL.createObjectURL(new Blob([trafficReport(summary, format)], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `singdeck-traffic-${summary.dimension}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function TrafficAnalytics() {
  const { snapshot, profile, language, t } = useWorkspace();
  const { status, connectionTraffic, runtime } = snapshot;
  const minimumSeconds = Math.ceil(profile.preferences.intervalMs / 1000);
  const [dimension, setDimension] = useState<TrafficDimension>("domain");
  const [windowSeconds, setWindowSeconds] = useState(profile.preferences.windowSeconds);
  const [draft, setDraft] = useState(String(Math.max(minimumSeconds, windowSeconds)));
  const [clock, setClock] = useState(Date.now);
  const heading = useRef<HTMLHeadingElement>(null);
  const windowHeading = useRef<HTMLHeadingElement>(null);
  const focusWindowResult = useRef(false);
  useLayoutEffect(() => {
    if (focusWindowResult.current) {
      focusWindowResult.current = false;
      windowHeading.current?.focus();
    }
  }, [windowSeconds]);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const lastStatusAt = runtime.lastFrameAt.status;
  const now = Math.max(clock, lastStatusAt ?? 0, connectionTraffic.samples.at(-1)?.observedAt ?? 0);
  const seconds = Math.max(minimumSeconds, windowSeconds);
  const since = now - seconds * 1000;
  const summary = useMemo(
    () => summarizeTraffic(connectionTraffic, dimension, since, now),
    [connectionTraffic, dimension, since, now],
  );
  const rateSamples = useMemo(
    () => runtime.samples.filter(({ time }) => time >= since && time <= now),
    [runtime.samples, since, now],
  );
  const ratePoints = useMemo(() => runtimeChartPoints(rateSamples), [rateSamples]);
  const chartTime = useMemo(
    () => new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    [language],
  );
  const percent = useMemo(() => new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 2 }), [language]);

  const draftSeconds = Number(draft);
  const validDraft = Number.isInteger(draftSeconds) && draftSeconds >= minimumSeconds && draftSeconds <= 300;
  const changeWindow = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validDraft || draftSeconds === seconds) return;
    focusWindowResult.current = true;
    setWindowSeconds(draftSeconds);
  };
  const staleCore = lastStatusAt === undefined || snapshot.phase !== "connected" ||
    now - lastStatusAt > profile.preferences.intervalMs * runtimeStaleIntervals ||
    runtime.events.some((event) => event.kind === "restart" && event.time > lastStatusAt);
  const coreTotals = status?.trafficAvailable
    ? { uplink: status.uplinkTotal, downlink: status.downlinkTotal }
    : undefined;
  const total = totalBytes(summary.totals);
  const hasSamples = total > 0n;
  const groupLabel = (label: string) => dimension === "network"
    ? label.toUpperCase() : dimension === "ipVersion" ? `IPv${label}` : label;
  const rows = summary.ranked.slice(0, maxRows).map((group) => ({
    ...group, displayLabel: groupLabel(group.label!), key: `group:${group.label}`,
  }));
  if (summary.ranked.length > maxRows) {
    const other = summary.ranked.slice(maxRows).reduce((sum, group) => ({
      uplink: sum.uplink + group.uplink, downlink: sum.downlink + group.downlink,
    }), { uplink: 0n, downlink: 0n });
    rows.push({ ...other, label: null, displayLabel: t("Other groups"), key: "other" });
  }
  if (summary.unattributed) {
    rows.push({ ...summary.unattributed, displayLabel: t("Unattributed"), key: "unknown" });
  }

  return (
    <div className="feature-stack">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-4">
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
          {t("Traffic analytics")}
        </h1>
        <form onSubmit={changeWindow} className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1.5">
            <label htmlFor="traffic-window" className="text-sm font-medium">{t("Window in seconds")}</label>
            <Input id="traffic-window" type="number" min={minimumSeconds} max={300} step={1} required
              value={draft} onChange={(event) => setDraft(event.target.value)} className="w-28"
              aria-describedby="traffic-window-help" />
          </div>
          <Button type="submit" variant="outline" disabled={!validDraft || draftSeconds === seconds}>
            {t("Apply window")}
          </Button>
          <span className="sr-only" id="traffic-window-help">{t("Choose a window between {min} and 300 seconds.", { min: minimumSeconds })}</span>
        </form>
      </div>

      <div className="grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Panel title={<h2>{t("Core cumulative traffic")}</h2>}>
          <DirectionTotals totals={coreTotals} />
          {staleCore && coreTotals && <p className="footnote mt-2">{t("Retained data may be stale.")}</p>}
        </Panel>
        <Panel title={<h2>{t("Observed this session")}</h2>}>
          <DirectionTotals totals={connectionTraffic.observedSince === undefined ? undefined : connectionTraffic.observedTotal} />
        </Panel>
        <Panel title={<h2 ref={windowHeading} tabIndex={-1}>{t("Observed in the last {seconds}s", { seconds })}</h2>}>
          <DirectionTotals totals={hasSamples || !summary.incomplete ? summary.totals : undefined} />
          <p className="footnote mt-2">{t("Windows group whole updates by receipt time.")}</p>
        </Panel>
      </div>

      <RuntimeChart title="Core traffic rate" points={ratePoints} series={rateSeries} format={formatRate} chartTime={chartTime} t={t} />

      <section className="feature-stack" aria-labelledby="traffic-breakdown">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 id="traffic-breakdown" className="font-semibold">{t("Connection traffic breakdown")}</h2>
            <Choice label="Group traffic by" value={dimension}
              onChange={(value) => { if (Object.hasOwn(trafficDimensions, value)) setDimension(value as TrafficDimension); }}
              options={dimensions.map(([value, label]) => ({ value, label: t(label) }))} />
          </div>
          <div className="flex flex-wrap gap-2" aria-label={t("Export selected breakdown")} role="group">
            <Button variant="outline" size="sm" disabled={!hasSamples} onClick={() => saveReport(summary, "csv")}>
              <Download /> {t("Export CSV")}
            </Button>
            <Button variant="outline" size="sm" disabled={!hasSamples} onClick={() => saveReport(summary, "json")}>
              <Download /> {t("Export JSON")}
            </Button>
          </div>
        </div>

        {summary.incomplete && (
          <Notice title={summary.historyTruncated ? "Traffic history truncated" : "Partial observation window"}>
            {summary.historyTruncated
              ? "Some measured traffic is outside the retained sample limit."
              : "This window includes time when the browser had no complete connection observation."}
          </Notice>
        )}
        {hasSamples ? (
          <Panel title={<h3>{t("Top contributors")}</h3>}>
            <table className="w-full table-fixed text-sm" aria-label={t("Observed traffic by {dimension}", { dimension: t(trafficDimensions[dimension]) })}>
              <thead>
                <tr className="border-b text-muted-foreground">
                  <th className="w-[34%] wrap-anywhere py-2 pe-1 text-start font-medium" scope="col">{t(trafficDimensions[dimension])}</th>
                  <th className="w-[21%] wrap-anywhere py-2 text-end font-medium" scope="col">{t("Upload")}</th>
                  <th className="w-[28%] wrap-anywhere py-2 text-end font-medium" scope="col">{t("Download")}</th>
                  <th className="wrap-anywhere py-2 text-end font-medium" scope="col">{t("Share")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key} className="border-b last:border-b-0">
                    <th className="wrap-anywhere py-2 pe-2 text-start font-medium" scope="row"><bdi className="whitespace-break-spaces">{row.displayLabel}</bdi></th>
                    <td className="wrap-anywhere py-2 text-end tabular-nums">{bytes(row.uplink)}</td>
                    <td className="wrap-anywhere py-2 text-end tabular-nums">{bytes(row.downlink)}</td>
                    <td className="py-2 text-end tabular-nums">{percent.format(trafficShare(totalBytes(row), total) / 10_000)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="footnote mt-3">{t("Shares use measured bytes in this window. Exports include all groups for the selected dimension.")}</p>
            {dimension === "rule" && <p className="footnote">{t("Rule exports use rank numbers to omit private match conditions.")}</p>}
          </Panel>
        ) : (
          <EmptyState title="No observed connection traffic" description="The browser has not measured per-connection traffic in this window." />
        )}
      </section>
    </div>
  );
}

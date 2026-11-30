import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useWorkspace } from "@/app/context";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useRuntimeStale } from "@/features/dashboard/use-runtime-stale";
import { bytes } from "@/lib/format";
import type { Translate } from "@/lib/i18n";
import { ServiceStatus_Type } from "@/proto/daemon/started_service_pb";
import { projectOverviewStatus, type InstanceOverviewResult, type OverviewStatusObservation } from "./foreground-overview";
import type { Profile } from "./profiles";

const maxSelected = 2;
const serviceLabels: Record<ServiceStatus_Type, string> = {
  [ServiceStatus_Type.IDLE]: "Idle",
  [ServiceStatus_Type.STARTING]: "Starting",
  [ServiceStatus_Type.STARTED]: "Running",
  [ServiceStatus_Type.STOPPING]: "Stopping",
  [ServiceStatus_Type.FATAL]: "Fatal",
};
const attemptLabels: Record<InstanceOverviewResult["kind"], string> = {
  sampled: "Sampled",
  deferred: "Sampling deferred",
  unavailable: "Unavailable",
  "timed-out": "Timed out",
  unsupported: "Unsupported",
};

type Metric = readonly [label: string, value: ReactNode];

function measurementTime(observedAt: number | undefined, language: string) {
  if (observedAt === undefined) return undefined;
  const date = new Date(observedAt);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(language)}</time>;
}

function observationMetrics(observation: OverviewStatusObservation | undefined, language: string): Metric[] {
  return [
    ["Last observed", measurementTime(observation?.observedAt, language)],
    ["Memory", bytes(observation?.memory)],
    ["Goroutines", observation?.goroutines],
    ["Inbound connections", observation?.connectionsIn],
    ["Outbound connections", observation?.connectionsOut],
    ["Cumulative download", bytes(observation?.downlinkTotal)],
    ["Cumulative upload", bytes(observation?.uplinkTotal)],
  ];
}

function Metrics({ items, t }: { items: readonly Metric[]; t: Translate }) {
  return (
    <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3 xl:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0 wrap-anywhere">
          <dt className="text-xs text-muted-foreground">{t(label)}</dt>
          <dd className="text-sm tabular-nums">{value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

function rate(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? `${bytes(value)}/s` : undefined;
}

type SamplingRun = {
  signal: AbortSignal;
  route: string;
  stop: () => void;
};
type SamplingReport = {
  run: SamplingRun;
  selected: ReadonlySet<string>;
  results: ReadonlyMap<string, InstanceOverviewResult>;
  current?: string;
};

export function ForegroundOverviewPanel({ locked }: { locked: boolean }) {
  const {
    profile, profiles, snapshot, savedCredentialProfiles, captureInstanceOverviewAuthority,
    sampleSavedInstance, language, t,
  } = useWorkspace();
  const headingId = useId();
  const [selection, setSelection] = useState<string[]>([]);
  const [report, setReport] = useState<SamplingReport>();
  const [running, setRunning] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [announcement, setAnnouncement] = useState("");
  const startButton = useRef<HTMLButtonElement>(null);
  const currentRun = useRef<SamplingRun>(undefined);
  const workerOccupied = useRef(false);
  const mounted = useRef(false);

  const { phase, service, status, version, runtime } = snapshot;
  const occupied = profile.mode === "native" && (phase === "connecting" || phase === "connected" || phase === "reconnecting");
  const stale = useRuntimeStale(snapshot, profile.preferences.intervalMs);
  const observedAt = runtime.lastFrameAt.status;
  const latest = runtime.samples.at(-1);
  const reachable = Boolean(occupied && phase === "connected" && !snapshot.authenticationFailed &&
    snapshot.loaded.status && !snapshot.streamErrors.status && !stale && latest &&
    observedAt !== undefined && latest.time === observedAt);
  const lifecycle = reachable && snapshot.loaded.service && !snapshot.streamErrors.service && service
    ? serviceLabels[service.status] : undefined;
  const ready = lifecycle !== undefined && service?.status === ServiceStatus_Type.STARTED && snapshot.serviceActionsReady;
  const projected = ready && status && observedAt !== undefined ? projectOverviewStatus(status, observedAt) : undefined;
  const activeObservation = projected && {
    ...projected,
    // Only the live runtime can establish zero outbound connections without traffic tracking.
    connectionsOut: projected.connectionsOut ?? (latest?.connectionsOut === 0 ? 0 : undefined),
  };

  const eligible = profiles.filter((item) => item.mode === "native" && (!occupied || item.id !== profile.id) &&
    savedCredentialProfiles.includes(item.id));
  const selected = eligible.filter(({ id }) => selection.includes(id));

  const discard = useCallback(() => {
    const run = currentRun.current;
    currentRun.current = undefined;
    run?.stop();
    setReport(undefined);
    setAnnouncement("");
  }, []);

  useEffect(() => {
    mounted.current = true;
    function visibilityChanged() {
      setVisible(!document.hidden);
      if (document.hidden) discard();
    }
    function routeChanged() {
      const run = currentRun.current;
      if (run && location.hash !== run.route) discard();
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("hashchange", routeChanged);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("hashchange", routeChanged);
      const run = currentRun.current;
      currentRun.current = undefined;
      run?.stop();
    };
  }, [discard]);

  function select(binding: Profile, checked: boolean) {
    if (workerOccupied.current) return;
    const previous = selected.map(({ id }) => id);
    if (checked && previous.length >= maxSelected) return;
    setSelection(checked ? [...previous, binding.id] : previous.filter((id) => id !== binding.id));
  }

  async function sample() {
    if (workerOccupied.current || locked || document.hidden || !selected.length) return;
    discard();
    const authority = captureInstanceOverviewAuthority();
    if (authority.aborted) return;
    const controller = new AbortController();
    const run: SamplingRun = {
      signal: AbortSignal.any([controller.signal, authority]),
      route: location.hash,
      stop() {
        authority.removeEventListener("abort", discard);
        controller.abort();
      },
    };
    currentRun.current = run;
    // Completed results still depend on the authority that admitted the sample.
    authority.addEventListener("abort", discard, { once: true });
    const active = () => currentRun.current === run && !run.signal.aborted && !document.hidden && location.hash === run.route;
    const update = (change: (previous: SamplingReport) => SamplingReport) => {
      setReport((previous) => previous?.run === run ? change(previous) : previous);
    };

    workerOccupied.current = true;
    setRunning(true);
    setReport({ run, selected: new Set(selected.map(({ id }) => id)), results: new Map() });
    try {
      for (const binding of selected) {
        if (!active()) return;
        update((previous) => ({ ...previous, current: binding.id }));
        const result = await sampleSavedInstance(binding, run.signal);
        if (!active()) return;
        update((previous) => ({
          ...previous,
          results: new Map(previous.results).set(binding.id, result),
          current: undefined,
        }));
      }
      setAnnouncement("Sampling complete.");
    } catch {
      if (active()) {
        update((previous) => {
          const results = new Map(previous.results);
          if (previous.current) results.set(previous.current, { kind: "unavailable" });
          return { ...previous, current: undefined, selected: new Set(results.keys()), results };
        });
        setAnnouncement("Sampling stopped.");
      }
    } finally {
      if (!active() && currentRun.current === run) discard();
      workerOccupied.current = false;
      if (mounted.current) setRunning(false);
    }
  }

  const currentReport = visible && report && !report.run.signal.aborted ? report : undefined;
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-3">
      <h2 id={headingId} className="text-lg font-semibold">{t("Instance overview")}</h2>
      <Card>
        <CardHeader><h3 className="text-base font-medium">{t("Active instance")}</h3></CardHeader>
        <CardContent className="grid min-w-0 gap-3">
          {occupied ? (
            <>
              <p className="wrap-anywhere font-medium">{profile.name}</p>
              <Metrics t={t} items={[
                ["Reachability", t(reachable ? "Reachable" : "Unavailable")],
                ["Service lifecycle", lifecycle ? t(lifecycle) : undefined],
                ["Core version", reachable ? version?.version : undefined],
                ["API version", reachable ? version?.apiVersion : undefined],
                ...observationMetrics(activeObservation, language),
                ["Download rate", activeObservation && rate(latest?.down)],
                ["Upload rate", activeObservation && rate(latest?.up)],
                ["Warnings", ready ? snapshot.warnings?.length : undefined],
              ]} />
            </>
          ) : <p className="text-sm text-muted-foreground">{t("No active native instance.")}</p>}
        </CardContent>
      </Card>

      <div className="grid min-w-0 gap-3">
        <h3 className="text-base font-medium">{t("Saved inactive instances")}</h3>
        {eligible.length ? (
          <>
            <p className="text-sm text-muted-foreground">{t("Select up to two saved inactive instances to sample.")}</p>
            <ul className="grid min-w-0 gap-2">
              {eligible.map((item) => {
                const checked = selected.some(({ id }) => id === item.id);
                const result = currentReport?.results.get(item.id);
                const duplicateName = eligible.some(({ name, id }) => name === item.name && id !== item.id);
                const label = result ? attemptLabels[result.kind]
                  : currentReport?.current === item.id ? "Sampling…"
                  : currentReport?.selected.has(item.id) ? "Waiting to sample" : "Not sampled";
                return (
                  <li key={item.id} className="min-w-0 rounded-md border p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <label className="flex min-w-0 items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring"
                          aria-label={t("Select {name} for sampling", {
                            name: duplicateName ? `${item.name} · ${item.endpoint}` : item.name,
                          })}
                          checked={checked}
                          disabled={running || locked || (!checked && selected.length >= maxSelected)}
                          onChange={(event) => select(item, event.currentTarget.checked)}
                        />
                        <span className="min-w-0 wrap-anywhere">
                          <span className="block font-medium">{item.name}</span>
                          {duplicateName && <span className="text-xs text-muted-foreground">{item.endpoint}</span>}
                        </span>
                      </label>
                      <div role="status" className="text-sm text-muted-foreground">
                        <span>{t(label)}</span>
                        {result?.kind === "deferred" && <p>{t("Shares the active API origin.")}</p>}
                      </div>
                    </div>
                    {result?.kind === "sampled" && (
                      <div className="mt-3">
                        <Metrics t={t} items={[
                          ["Reachability", t("Reachable")],
                          ["Service lifecycle", undefined],
                          ["Core version", result.version],
                          ["API version", result.apiVersion],
                          ...observationMetrics(result.observation, language),
                          ["Download rate", undefined],
                          ["Upload rate", undefined],
                          ["Warnings", undefined],
                        ]} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button ref={startButton} aria-disabled={running} className="aria-disabled:opacity-50"
                disabled={locked || !visible || !selected.length} onClick={() => void sample()}>
                {t("Sample selected instances")}
              </Button>
              {running && (
                <Button variant="outline" disabled={!currentReport} onClick={() => {
                  discard();
                  setAnnouncement("Sampling canceled.");
                  startButton.current?.focus();
                }}>{t("Cancel sampling")}</Button>
              )}
            </div>
            <p role="status" className="text-sm text-muted-foreground">{announcement && t(announcement)}</p>
          </>
        ) : <p className="text-sm text-muted-foreground">{t("No saved inactive instances to sample.")}</p>}
      </div>
    </section>
  );
}

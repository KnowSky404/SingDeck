import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { authenticationErrorMessage } from "@/api/errors";
import type { InstanceSession } from "@/api/session";
import type { Snapshot } from "@/api/state";
import { hasUnnamedHeadingCollision, TAILSCALE_ENDPOINT_LIMIT, tailscaleStateLabels, type TailscaleTopology } from "@/api/tailscale";
import { useWorkspace } from "@/app/context";
import { Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Translate } from "@/lib/i18n";
import { ServiceStatus_Type } from "@/proto/daemon/started_service_pb";

const tailscaleStatusHash = "#/settings/tailscale";

const inboxReadMessages = {
  pending: "Waiting for the core to confirm unread status…",
  read: "Taildrop inbox marked as read.",
  unconfirmed: "The core did not confirm the unread state. Check the current count before trying again.",
  unavailable: "Marking the Taildrop inbox as read is unavailable on this endpoint.",
  failed: "Could not mark the Taildrop inbox as read.",
  stale: "The inbox status changed. Review the current unread count.",
} as const;

type InboxReadSelection = { session: InstanceSession; target: number; unread: number; tag: string };
type PendingInboxRead = { session: InstanceSession; status: "pending"; tag: string; visit: AbortController };
type InboxReadFeedback = PendingInboxRead | {
  session: InstanceSession; status: Exclude<keyof typeof inboxReadMessages, "pending">; tag?: string;
};

function hasCurrentInboxReadTarget(snapshot: Snapshot, { target, unread, tag }: InboxReadSelection, unnamedHeading: string) {
  return snapshot.detailChannel === "tailscale" && snapshot.serviceActionsReady &&
    !snapshot.authenticationFailed && !snapshot.streamErrors.status && !snapshot.streamErrors.tailscale &&
    !hasUnnamedHeadingCollision(snapshot.tailscaleEndpoints, tag, unnamedHeading) &&
    snapshot.tailscaleEndpoints?.some(({ taildropReadTarget, unreadFileCount }) =>
      taildropReadTarget === target && unreadFileCount === unread);
}

function Topology({ topology, t }: { topology: TailscaleTopology; t: Translate }) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const { self, exit, groups, limited } = topology;
  const visibleGroups = groups.map(({ number, peers }) => ({
    number,
    peers: peers.map((peer) => ({
      number: peer.number,
      label: peer.name ?? t("Peer {number}", { number: peer.number }),
      status: t(peer.online ? "Online" : "Offline"),
    })).filter(({ label, status }) => label.toLowerCase().includes(term) || status.toLowerCase().includes(term)),
  })).filter(({ peers }) => peers.length);

  return (
    <div className="space-y-3">
      <dl className="detail-list">
        {self && (
          <div>
            <dt>{t("This device")}</dt>
            <dd><bdi>{self.name ?? t("Name unavailable")}</bdi> · {t(self.online ? "Online" : "Offline")}</dd>
          </div>
        )}
        <div>
          <dt>{t("Exit node")}</dt>
          <dd><bdi>{exit ? exit.name ?? t("Exit node selected") : t("No exit node reported")}</bdi></dd>
        </div>
      </dl>
      {groups.length > 0 && (
        <>
          <label className="flex flex-col gap-1 text-sm sm:max-w-64">
            {t("Filter peers")}
            <Input autoComplete="off" maxLength={80} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          {visibleGroups.map(({ number, peers }) => (
            <div key={number} className="space-y-1">
              <h4 className="text-sm font-medium">{t("Peer group {number}", { number })}</h4>
              <ul className="divide-y rounded-md border [&>li]:px-2">
                {peers.map(({ number, label, status }) => (
                  <li key={number} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5 text-sm">
                    <bdi className="min-w-0 wrap-anywhere">{label}</bdi><span className="text-muted-foreground">{status}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {visibleGroups.length === 0 && <p role="status">{t("No matching peers.")}</p>}
        </>
      )}
      {groups.length === 0 && !limited && <p className="footnote">{t("No peers reported.")}</p>}
      {limited && <p className="footnote">{t("Some peers could not be displayed.")}</p>}
    </div>
  );
}

export default function TailscaleStatus() {
  const { profile, session, snapshot, disconnecting, t } = useWorkspace();
  const unnamedHeading = t("Unnamed endpoint");
  const currentUnnamedHeading = useRef(unnamedHeading);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelMarkRead = useRef<HTMLButtonElement>(null);
  const markReadTrigger = useRef<HTMLButtonElement>(null);
  const pendingMarkRead = useRef<PendingInboxRead>(null);
  const [selection, setSelection] = useState<InboxReadSelection>();
  const [feedback, setFeedback] = useState<InboxReadFeedback>();
  useLayoutEffect(() => {
    currentUnnamedHeading.current = unnamedHeading;
    const pending = pendingMarkRead.current;
    if (pending?.session === session && hasUnnamedHeadingCollision(snapshot.tailscaleEndpoints, pending.tag, unnamedHeading)) {
      pendingMarkRead.current = null;
      pending.visit.abort();
    }
  }, [session, snapshot.tailscaleEndpoints, unnamedHeading]);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [session]);
  useEffect(() => {
    function endVisit() {
      pendingMarkRead.current?.visit.abort();
      pendingMarkRead.current = null;
    }
    const handleHashChange = (event: HashChangeEvent) => {
      if (new URL(event.oldURL).hash !== tailscaleStatusHash || new URL(event.newURL).hash === tailscaleStatusHash) return;
      endVisit();
      markReadTrigger.current = null;
      setSelection(undefined);
      setFeedback(undefined);
      if (location.hash === tailscaleStatusHash) heading.current?.focus({ preventScroll: true });
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => {
      window.removeEventListener("hashchange", handleHashChange);
      endVisit();
    };
  }, [session]);

  const action = feedback?.session === session ? feedback.status : undefined;
  const marking = action === "pending";
  if (feedback?.session === session && feedback.tag && (feedback.status === "pending" || feedback.status === "read") &&
      hasUnnamedHeadingCollision(snapshot.tailscaleEndpoints, feedback.tag, unnamedHeading)) {
    setFeedback({ session, status: "unconfirmed" });
  }
  const selected = selection?.session === session && !disconnecting && hasCurrentInboxReadTarget(snapshot, selection, unnamedHeading)
    ? selection : undefined;
  if (selection && !selected) {
    setSelection(undefined);
    if (selection.session === session) setFeedback({ session, status: "stale" });
  }

  const confirmMarkRead = () => {
    if (!selected || marking || pendingMarkRead.current) return;
    setSelection(undefined);
    if (location.hash !== tailscaleStatusHash || !hasCurrentInboxReadTarget(session.getSnapshot(), selected, unnamedHeading)) {
      setFeedback({ session, status: "stale" });
      return;
    }
    const pending = { session, status: "pending", tag: selected.tag, visit: new AbortController() } as const;
    pendingMarkRead.current = pending;
    setFeedback(pending);
    void session.markTaildropInboxRead(selected.target, selected.unread, () => currentUnnamedHeading.current, pending.visit.signal).then((status) => {
      if (pendingMarkRead.current !== pending || pending.visit.signal.aborted) return;
      pendingMarkRead.current = null;
      setFeedback((current) => current === pending ? { session, status, tag: pending.tag } : current);
    });
  };

  const capability = snapshot.capabilities.tailscale.status;
  const currentDetail = snapshot.detailChannel === "tailscale" && snapshot.serviceActionsReady;
  const { streamErrors } = snapshot;
  const detailError = currentDetail ? streamErrors.tailscale : undefined;
  const prerequisiteError = streamErrors.status === authenticationErrorMessage
    ? "Runtime status access was denied. Check the runtime API access policy."
    : streamErrors.service === authenticationErrorMessage
      ? "Service status access was denied. Check the service API access policy."
      : streamErrors.status ?? streamErrors.service;
  const authorityError = snapshot.authenticationFailed ? authenticationErrorMessage : prerequisiteError;
  const error = detailError === authenticationErrorMessage
    ? "Tailscale status access was denied. Check the Tailscale API access policy."
    : detailError;
  const lifecycle = snapshot.service?.status;
  const endpoints = currentDetail ? snapshot.tailscaleEndpoints : undefined;

  let content;
  if (profile.mode === "mock") {
    content = <p>{t("Connect to a native instance to view Tailscale status.")}</p>;
  } else if (authorityError) {
    content = <Notice title="Tailscale status interrupted">{t(authorityError)}</Notice>;
  } else if (snapshot.phase === "error") {
    content = <p role="status">{t("Reconnect to the core to view Tailscale status.")}</p>;
  } else if (detailError && (capability === "unavailable" || capability === "unsupported")) {
    content = <p role="status">{t("Tailscale status is unavailable on this instance.")}</p>;
  } else if (error) {
    content = <Notice title="Tailscale status interrupted">{t(error)}</Notice>;
  } else if (lifecycle === ServiceStatus_Type.FATAL) {
    content = <Notice title="Tailscale status unavailable">{t("The service reported a fatal error. Inspect the instance locally.")}</Notice>;
  } else if (lifecycle === ServiceStatus_Type.IDLE || lifecycle === ServiceStatus_Type.STOPPING) {
    content = <p role="status">{t(lifecycle === ServiceStatus_Type.STOPPING
      ? "Stopping" : "The core service is stopped. Start it to view Tailscale status.")}</p>;
  } else if (!endpoints || lifecycle !== ServiceStatus_Type.STARTED) {
    content = <p role="status">{t("Waiting for Tailscale status…")}</p>;
  } else if (!endpoints.length) {
    content = <p role="status">{t("No Tailscale endpoints reported.")}</p>;
  } else {
    content = (
      <>
        <ul className="divide-y">
          {endpoints.map(({ tag, state, unreadFileCount, taildropReadTarget, topology, topologyLimited }, index) => (
            <li key={`${tag}-${index}`} className="space-y-2 py-3">
              <h3 className="font-medium wrap-anywhere">{tag || unnamedHeading}</h3>
              <dl className="detail-list">
                <div>
                  <dt>{t("Backend state")}</dt>
                  <dd>{t(tailscaleStateLabels[state])}</dd>
                </div>
                {unreadFileCount !== undefined && (
                  <div>
                    <dt>{t("Unread Taildrop files")}</dt>
                    <dd>{unreadFileCount}</dd>
                  </div>
                )}
              </dl>
              {taildropReadTarget !== undefined && unreadFileCount !== undefined && unreadFileCount > 0 &&
                !hasUnnamedHeadingCollision(endpoints, tag, unnamedHeading) && (
                <div className="button-row">
                  <Button key={taildropReadTarget} variant="outline" disabled={disconnecting || marking} onClick={(event) => {
                    const next = { session, target: taildropReadTarget, unread: unreadFileCount, tag };
                    if (location.hash !== tailscaleStatusHash || !hasCurrentInboxReadTarget(session.getSnapshot(), next, unnamedHeading)) {
                      setFeedback({ session, status: "stale" });
                      return;
                    }
                    markReadTrigger.current = event.currentTarget;
                    setFeedback(undefined);
                    setSelection(next);
                  }}>{t("Mark inbox read")}</Button>
                </div>
              )}
              {topology && <Topology t={t} topology={topology} />}
              {topologyLimited && <p className="footnote">{t("Topology details unavailable.")}</p>}
            </li>
          ))}
        </ul>
        {endpoints.length === TAILSCALE_ENDPOINT_LIMIT && (
          <p className="footnote">{t("Showing up to {count} endpoints.", { count: endpoints.length })}</p>
        )}
      </>
    );
  }

  return (
    <div className="feature-stack">
      <h1 ref={heading} tabIndex={-1} className="w-fit rounded-sm text-xl font-semibold">{t("Tailscale endpoint status")}</h1>
      <Panel title={<h2>{t("Tailscale endpoints")}</h2>}>
        {content}
        <p role="status">{action && t(inboxReadMessages[action])}</p>
        <div className="button-row">
          <Button variant="outline" asChild>
            <a href="#/settings">{t("Back to Settings")}</a>
          </Button>
        </div>
      </Panel>
      <Dialog open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelection(undefined); }}>
        <DialogContent closeLabel={t("Close")}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelMarkRead.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const trigger = markReadTrigger.current;
            if (trigger?.isConnected && !trigger.disabled) trigger.focus();
            else heading.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("Mark inbox read?")}</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {selected && <><bdi className="font-medium">{selected.tag}</bdi>{". "}</>}
              {t("This clears the unread state for this endpoint across dashboards. Files stay in the inbox.")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button ref={cancelMarkRead} variant="outline">{t("Cancel")}</Button></DialogClose>
            <Button disabled={!selected || marking} onClick={confirmMarkRead}>{t("Mark inbox read")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

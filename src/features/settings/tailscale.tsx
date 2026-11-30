import { useEffect, useRef, useState } from "react";
import { authenticationErrorMessage } from "@/api/errors";
import type { InstanceSession } from "@/api/session";
import type { Snapshot } from "@/api/state";
import { TAILSCALE_ENDPOINT_LIMIT, tailscaleStateLabels } from "@/api/tailscale";
import { useWorkspace } from "@/app/context";
import { Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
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
type InboxReadFeedback = { session: InstanceSession; status: keyof typeof inboxReadMessages };

function hasCurrentInboxReadTarget(snapshot: Snapshot, { target, unread }: InboxReadSelection) {
  return snapshot.detailChannel === "tailscale" && snapshot.serviceActionsReady &&
    !snapshot.authenticationFailed && !snapshot.streamErrors.status && !snapshot.streamErrors.tailscale &&
    snapshot.tailscaleEndpoints?.some(({ taildropReadTarget, unreadFileCount }) =>
      taildropReadTarget === target && unreadFileCount === unread);
}

export default function TailscaleStatus() {
  const { profile, session, snapshot, disconnecting, t } = useWorkspace();
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelMarkRead = useRef<HTMLButtonElement>(null);
  const markReadTrigger = useRef<HTMLButtonElement>(null);
  const pendingMarkRead = useRef<AbortController>(null);
  const [selection, setSelection] = useState<InboxReadSelection>();
  const [feedback, setFeedback] = useState<InboxReadFeedback>();
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [session]);
  useEffect(() => {
    function endVisit() {
      pendingMarkRead.current?.abort();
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
  const selected = selection?.session === session && !disconnecting && hasCurrentInboxReadTarget(snapshot, selection)
    ? selection : undefined;
  if (selection && !selected) {
    setSelection(undefined);
    if (selection.session === session) setFeedback({ session, status: "stale" });
  }

  const confirmMarkRead = () => {
    if (!selected || marking || pendingMarkRead.current) return;
    setSelection(undefined);
    if (location.hash !== tailscaleStatusHash || !hasCurrentInboxReadTarget(session.getSnapshot(), selected)) {
      setFeedback({ session, status: "stale" });
      return;
    }
    const visit = new AbortController();
    pendingMarkRead.current = visit;
    const pending = { session, status: "pending" } as const;
    setFeedback(pending);
    void session.markTaildropInboxRead(selected.target, selected.unread, visit.signal).then((status) => {
      if (pendingMarkRead.current !== visit || visit.signal.aborted) return;
      pendingMarkRead.current = null;
      setFeedback((current) => current === pending ? { session, status } : current);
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
          {endpoints.map(({ tag, state, unreadFileCount, taildropReadTarget }, index) => (
            <li key={index} className="py-3">
              <h3 className="font-medium wrap-anywhere">{tag || t("Unnamed endpoint")}</h3>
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
              {taildropReadTarget !== undefined && unreadFileCount !== undefined && unreadFileCount > 0 && (
                <div className="button-row">
                  <Button key={taildropReadTarget} variant="outline" disabled={disconnecting || marking} onClick={(event) => {
                    const next = { session, target: taildropReadTarget, unread: unreadFileCount, tag };
                    if (location.hash !== tailscaleStatusHash || !hasCurrentInboxReadTarget(session.getSnapshot(), next)) {
                      setFeedback({ session, status: "stale" });
                      return;
                    }
                    markReadTrigger.current = event.currentTarget;
                    setFeedback(undefined);
                    setSelection(next);
                  }}>{t("Mark inbox read")}</Button>
                </div>
              )}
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
              {selected && <><bdi className="font-medium">{selected.tag || t("Unnamed endpoint")}</bdi>{". "}</>}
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

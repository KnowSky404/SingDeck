import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { authenticationErrorMessage } from "@/api/errors";
import type { InstanceSession } from "@/api/session";
import type { Snapshot } from "@/api/state";
import { TAILDROP_DOWNLOAD_LIMIT, type TaildropActionState } from "@/api/taildrop";
import { useWorkspace } from "@/app/context";
import { Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { ServiceStatus_Type } from "@/proto/daemon/started_service_pb";

const taildropInboxHash = "#/settings/taildrop";

const messages = {
  downloading: "Preparing file…",
  ready: "File ready to save.",
  canceled: "Download canceled. No file was saved.",
  "download-failed": "The download could not be verified. No file was saved.",
  deleting: "Waiting for the inbox to confirm deletion…",
  deleted: "The file is no longer listed in this inbox.",
  "delete-unconfirmed": "Deletion could not be confirmed. Check the current inbox before trying again.",
} as const;

const receivingMessages = {
  pending: "Waiting for the core to update Receiving files…",
  absent: "The transfer is no longer listed under Receiving files.",
  unconfirmed: "The transfer's disappearance could not be confirmed. Check Receiving files before trying again.",
  unavailable: "Canceling this incoming transfer is unavailable.",
  failed: "Could not request cancellation of this incoming transfer.",
  stale: "The incoming transfer changed. Check Receiving files.",
} as const;

type ReceivingSelection = { session: InstanceSession; id: number; visit: AbortSignal };
type ReceivingFeedback = { session: InstanceSession; status: keyof typeof receivingMessages };

function currentTaildropInbox(snapshot: Snapshot) {
  if (snapshot.detailChannel === "taildrop" && snapshot.serviceActionsReady && !snapshot.authenticationFailed &&
      !snapshot.streamErrors.status && !snapshot.streamErrors.taildrop)
    return snapshot.taildropInbox;
}

function completedActionBusy(action?: TaildropActionState) {
  return action === "downloading" || action === "ready" || action === "deleting";
}

export default function Taildrop() {
  const { profile, session, snapshot, disconnecting, t } = useWorkspace();
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const dismissReceiving = useRef<HTMLButtonElement>(null);
  const receivingTrigger = useRef<HTMLButtonElement>(null);
  const receivingVisit = useRef<AbortController>(null);
  const [selection, setSelection] = useState<{ session: InstanceSession; id: number }>();
  const [receivingSelection, setReceivingSelection] = useState<ReceivingSelection>();
  const [receivingFeedback, setReceivingFeedback] = useState<ReceivingFeedback>();
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [session]);
  useLayoutEffect(() => {
    const discardVisit = () => {
      receivingVisit.current?.abort();
      receivingVisit.current = null;
    };
    const handleHashChange = (event: HashChangeEvent) => {
      if (new URL(event.oldURL).hash !== taildropInboxHash || new URL(event.newURL).hash === taildropInboxHash) return;
      discardVisit();
      receivingTrigger.current = null;
      setReceivingSelection(undefined);
      setReceivingFeedback(undefined);
      if (location.hash === taildropInboxHash) heading.current?.focus({ preventScroll: true });
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => {
      window.removeEventListener("hashchange", handleHashChange);
      discardVisit();
    };
  }, [session]);

  const current = snapshot.detailChannel === "taildrop" && snapshot.serviceActionsReady;
  const detailError = current ? snapshot.streamErrors.taildrop : undefined;
  const inbox = currentTaildropInbox(snapshot);
  const action = current ? snapshot.taildropAction : undefined;
  const receivingStatus = receivingFeedback?.session === session ? receivingFeedback.status : undefined;
  const busy = disconnecting || completedActionBusy(action) || receivingStatus === "pending";
  const selected = selection?.session === session ? inbox?.files.find(({ id }) => id === selection.id) : undefined;
  const incoming = receivingSelection?.session === session && !receivingSelection.visit.aborted && !disconnecting
    ? inbox?.receiving.find(({ id }) => id === receivingSelection.id) : undefined;
  if (selection && !selected) setSelection(undefined);
  if (receivingSelection && !incoming) {
    setReceivingSelection(undefined);
    if (receivingSelection.session === session && !receivingSelection.visit.aborted)
      setReceivingFeedback({ session, status: "stale" });
  }

  const selectReceiving = (id: number, trigger: HTMLButtonElement) => {
    if (busy || location.hash !== taildropInboxHash) return;
    const latest = session.getSnapshot();
    if (completedActionBusy(latest.taildropAction)) return;
    if (!currentTaildropInbox(latest)?.receiving.some((row) => row.id === id)) {
      setReceivingFeedback({ session, status: "stale" });
      return;
    }
    const visit = (receivingVisit.current ??= new AbortController()).signal;
    receivingTrigger.current = trigger;
    setReceivingFeedback(undefined);
    setReceivingSelection({ session, id, visit });
  };

  const confirmReceivingCancellation = () => {
    if (!incoming || receivingSelection?.session !== session || busy) return;
    const { id, visit } = receivingSelection;
    setReceivingSelection(undefined);
    if (visit.aborted || location.hash !== taildropInboxHash) return;
    const latest = session.getSnapshot();
    if (completedActionBusy(latest.taildropAction)) return;
    if (!currentTaildropInbox(latest)?.receiving.some((row) => row.id === id)) {
      setReceivingFeedback({ session, status: "stale" });
      return;
    }
    const pending = { session, status: "pending" } as const;
    setReceivingFeedback(pending);
    void session.cancelTaildropReceiving(id, visit).then((status) => {
      if (visit.aborted) return;
      setReceivingFeedback((current) => current === pending ? { session, status } : current);
    });
  };

  const saveFile = () => {
    const payload = session.takeTaildropDownload();
    if (!payload) return;
    const url = URL.createObjectURL(payload.blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = payload.filename;
    try {
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      heading.current?.focus({ preventScroll: true });
    }
  };
  const { status: capability } = snapshot.capabilities.taildrop;
  const lifecycle = snapshot.service?.status;
  const prerequisiteError = snapshot.streamErrors.status === authenticationErrorMessage
    ? "Runtime status access was denied. Check the runtime API access policy."
    : snapshot.streamErrors.service === authenticationErrorMessage
      ? "Service status access was denied. Check the service API access policy."
      : snapshot.streamErrors.status ?? snapshot.streamErrors.service;

  let content;
  if (profile.mode === "mock") {
    content = <p>{t("Connect to a native instance to view the Taildrop inbox.")}</p>;
  } else if (snapshot.authenticationFailed || prerequisiteError) {
    content = <Notice title="Taildrop inbox interrupted">
      {t(snapshot.authenticationFailed ? authenticationErrorMessage : prerequisiteError ?? "")}
    </Notice>;
  } else if (lifecycle === ServiceStatus_Type.FATAL) {
    content = <Notice title="Taildrop inbox unavailable">{t("The service reported a fatal error. Inspect the instance locally.")}</Notice>;
  } else if (lifecycle === ServiceStatus_Type.IDLE || lifecycle === ServiceStatus_Type.STOPPING) {
    content = <p role="status">{t(lifecycle === ServiceStatus_Type.STOPPING
      ? "Stopping" : "The core service is stopped. Start it to view the Taildrop inbox.")}</p>;
  } else if (detailError && (capability === "unavailable" || capability === "unsupported")) {
    content = <p role="status">{t("Taildrop inbox is unavailable on this instance.")}</p>;
  } else if (inbox && !inbox.endpoint) {
    content = <p role="status">{t("The core did not report a Taildrop inbox.")}</p>;
  } else if (detailError) {
    content = <Notice title="Taildrop inbox interrupted">{t(detailError === authenticationErrorMessage
      ? "Taildrop access was denied. Check the Taildrop API access policy." : detailError)}</Notice>;
  } else if (!inbox) {
    content = <p role="status">{t("Waiting for the Taildrop inbox…")}</p>;
  } else {
    content = (
      <>
        <dl className="detail-list">
          <div>
            <dt>{t("Endpoint")}</dt>
            <dd className="wrap-anywhere"><bdi>{inbox.endpoint}</bdi></dd>
          </div>
        </dl>
        {inbox.files.length > 0 && (
          <p className="footnote">{t("Browser downloads are limited to 8 MiB per file.")}</p>
        )}
        {inbox.files.length === 0 && inbox.omitted === 0 && <p role="status">{t("No completed files reported.")}</p>}
        {inbox.omitted > 0 && (
          <p className="footnote">{t("{count} inbox files could not be displayed.", { count: inbox.omitted })}</p>
        )}
        <ul className="divide-y">
          {inbox.files.map(({ id, label, size }) => (
            <li key={id} className="space-y-2 py-3">
              <h3 className="font-medium wrap-anywhere"><bdi>{label}</bdi></h3>
              <p className="footnote">{t("{bytes} bytes", { bytes: size.toString() })}</p>
              <div className="button-row">
                <Button variant="outline" disabled={busy || size > BigInt(TAILDROP_DOWNLOAD_LIMIT)}
                  onClick={() => void session.downloadTaildrop(id)}>{t("Download")}</Button>
                <Button variant="outline" disabled={busy} onClick={(event) => {
                  deleteTrigger.current = event.currentTarget;
                  setSelection({ session, id });
                }}>{t("Delete")}</Button>
              </div>
            </li>
          ))}
        </ul>
      </>
    );
  }

  return (
    <div className="feature-stack">
      <h1 ref={heading} tabIndex={-1} className="w-fit rounded-sm text-xl font-semibold">{t("Taildrop inbox")}</h1>
      <Panel title={<h2>{t("Completed files")}</h2>}>
        {content}
        {action && <p role="status">{t(messages[action])}</p>}
        <div className="button-row">
          {action === "ready" && <Button onClick={saveFile}>{t("Save file")}</Button>}
          {(action === "downloading" || action === "ready") && (
            <Button variant="outline" onClick={session.cancelTaildropDownload}>{t("Cancel download")}</Button>
          )}
          <Button variant="outline" asChild>
            <a href="#/settings">{t("Back to Settings")}</a>
          </Button>
        </div>
      </Panel>
      {profile.mode === "native" && (inbox?.endpoint || receivingStatus) && (
        <section aria-labelledby="taildrop-receiving-heading" className="min-w-0">
          <Panel title={<h2 id="taildrop-receiving-heading">{t("Receiving files")}</h2>}>
            {inbox?.endpoint && (
              <>
                {inbox.receiving.length === 0 && inbox.receivingOmitted === 0 && (
                  <p>{t("No incoming transfers reported.")}</p>
                )}
                {inbox.receivingOmitted > 0 && (
                  <p className="footnote">{t("{count} incoming transfers could not be displayed.", { count: inbox.receivingOmitted })}</p>
                )}
                {inbox.receiving.length > 0 && (
                  <ul className="divide-y">
                    {inbox.receiving.map(({ id, label, sender, size, receivedBytes }) => (
                      <li key={id} className="space-y-2 py-3">
                        <h3 className="font-medium wrap-anywhere"><bdi>{label}</bdi></h3>
                        <dl className="detail-list">
                          {sender && <div><dt>{t("Sender")}</dt><dd><bdi>{sender}</bdi></dd></div>}
                          <div>
                            <dt>{t("Received")}</dt>
                            <dd>{size === undefined
                              ? t("{bytes} bytes · total size unknown", { bytes: receivedBytes.toString() })
                              : t("{received} of {total} bytes", { received: receivedBytes.toString(), total: size.toString() })}</dd>
                          </div>
                        </dl>
                        <div className="button-row">
                          <Button variant="outline" disabled={busy} onClick={(event) => selectReceiving(id, event.currentTarget)}>
                            {t("Cancel receiving")}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            <p role="status">{receivingStatus && t(receivingMessages[receivingStatus])}</p>
          </Panel>
        </section>
      )}
      <Dialog open={Boolean(selected)} onOpenChange={(open) => { if (!open) setSelection(undefined); }}>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelDelete.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const trigger = deleteTrigger.current;
            if (trigger?.isConnected && !trigger.disabled) trigger.focus();
            else heading.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("Delete inbox file?")}</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {t("The core will delete the file with this name from the current inbox.")}
              {" "}<bdi className="font-medium">{selected?.label}</bdi>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button ref={cancelDelete} variant="outline">{t("Cancel")}</Button></DialogClose>
            <Button variant="destructive" disabled={!selected || busy} onClick={() => {
              if (!selected) return;
              setSelection(undefined);
              void session.deleteTaildrop(selected.id);
            }}>{t("Delete file")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={Boolean(incoming)} onOpenChange={(open) => { if (!open) setReceivingSelection(undefined); }}>
        <DialogContent closeLabel={t("Close")}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            dismissReceiving.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (location.hash !== taildropInboxHash) return;
            const trigger = receivingTrigger.current;
            if (trigger?.isConnected && !trigger.disabled) trigger.focus();
            else heading.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("Cancel incoming transfer?")}</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              <bdi className="mb-1 block font-medium">{incoming?.label}</bdi>
              {t("The core will be asked to stop this transfer. A transfer that finishes first may appear under Completed files.")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button ref={dismissReceiving} variant="outline">{t("Cancel")}</Button></DialogClose>
            <Button variant="destructive" disabled={!incoming || busy} onClick={confirmReceivingCancellation}>
              {t("Cancel receiving")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

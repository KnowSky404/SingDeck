import { useEffect, useRef, useState } from "react";
import { authenticationErrorMessage } from "@/api/errors";
import type { InstanceSession } from "@/api/session";
import { TAILDROP_DOWNLOAD_LIMIT } from "@/api/taildrop";
import { useWorkspace } from "@/app/context";
import { Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { ServiceStatus_Type } from "@/proto/daemon/started_service_pb";

const messages = {
  downloading: "Preparing file…",
  ready: "File ready to save.",
  canceled: "Download canceled. No file was saved.",
  "download-failed": "The download could not be verified. No file was saved.",
  deleting: "Waiting for the inbox to confirm deletion…",
  deleted: "The file is no longer listed in this inbox.",
  "delete-unconfirmed": "Deletion could not be confirmed. Check the current inbox before trying again.",
} as const;

export default function Taildrop() {
  const { profile, session, snapshot, t } = useWorkspace();
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<{ session: InstanceSession; id: number }>();
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [session]);

  const current = snapshot.detailChannel === "taildrop" && snapshot.serviceActionsReady;
  const detailError = current ? snapshot.streamErrors.taildrop : undefined;
  const inbox = current && !detailError ? snapshot.taildropInbox : undefined;
  const action = current ? snapshot.taildropAction : undefined;
  const busy = action === "downloading" || action === "ready" || action === "deleting";
  const selected = selection?.session === session ? inbox?.files.find(({ id }) => id === selection.id) : undefined;
  if (selection && !selected) setSelection(undefined);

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
    </div>
  );
}

import { useEffect, useRef } from "react";
import { authenticationErrorMessage } from "@/api/errors";
import { TAILSCALE_ENDPOINT_LIMIT, tailscaleStateLabels } from "@/api/tailscale";
import { useWorkspace } from "@/app/context";
import { Notice, Panel } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { ServiceStatus_Type } from "@/proto/daemon/started_service_pb";

export default function TailscaleStatus() {
  const { profile, snapshot, t } = useWorkspace();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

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
          {endpoints.map(({ tag, state }, index) => (
            <li key={index} className="py-3">
              <h3 className="font-medium wrap-anywhere">{tag || t("Unnamed endpoint")}</h3>
              <dl className="detail-list">
                <div>
                  <dt>{t("Backend state")}</dt>
                  <dd>{t(tailscaleStateLabels[state])}</dd>
                </div>
              </dl>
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
        <div className="button-row">
          <Button variant="outline" asChild>
            <a href="#/settings">{t("Back to Settings")}</a>
          </Button>
        </div>
      </Panel>
    </div>
  );
}

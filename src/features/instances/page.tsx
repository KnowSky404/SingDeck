import { useEffect, useRef, useState, type FormEvent } from "react";
import { Ellipsis, LayoutGrid, List, Plus, Star } from "lucide-react";
import { useWorkspace } from "@/app/context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Notice } from "@/components/shared";
import { cn } from "@/lib/utils";
import { ForegroundOverviewPanel } from "./foreground-overview-panel";
import { PROFILE_LIMIT, type Profile } from "./profiles";

const statusLabels = {
  disconnected: "Disconnected",
  connecting: "Connecting",
  connected: "Connected",
  reconnecting: "Reconnecting",
  error: "Connection failed",
};

type Editor = { kind: "edit"; profile?: Profile } | { kind: "remove"; profile: Profile };
type CredentialAction = { kind: "enable"; run: () => Promise<void> } | { kind: "forget-all" };

export default function InstancesPage() {
  const workspace = useWorkspace();
  const { profiles, profile, snapshot, defaultInstanceId, restoring, remembering, t } = workspace;
  const [layout, setLayout] = useState("list");
  const [editor, setEditor] = useState<Editor>();
  const [credentialAction, setCredentialAction] = useState<CredentialAction>();
  const [credentialError, setCredentialError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const lastAction = useRef<HTMLElement | null>(null);
  const current = profiles.find((item) => item.id === editor?.profile?.id);
  const locked = restoring || remembering || workspace.disconnecting ||
    snapshot.phase === "connecting" || snapshot.phase === "reconnecting";
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  function open(next: Editor, element?: HTMLElement | null) {
    lastAction.current = element ?? addButton.current;
    setError("");
    setEditor(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editor?.kind !== "edit" || busy || locked) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await workspace.saveInstance({
        name: String(data.get("name") ?? ""),
        endpoint: String(data.get("endpoint") ?? ""),
        group: String(data.get("group") ?? ""),
        tags: String(data.get("tags") ?? "").split(","),
      }, editor.profile);
      setEditor(undefined);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the instance.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (editor?.kind !== "remove" || busy || locked) return;
    setBusy(true);
    setError("");
    try {
      await workspace.removeInstance(editor.profile);
      setEditor(undefined);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not remove the instance.");
    } finally {
      setBusy(false);
    }
  }

  async function change(action: () => Promise<void>) {
    setError("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not update the instance list.");
    }
  }

  async function confirmCredentialAction() {
    if (!credentialAction || busy) return;
    setBusy(true);
    setCredentialError("");
    try {
      if (credentialAction.kind === "enable") await credentialAction.run();
      else workspace.forgetAllSavedCredentials();
      setCredentialAction(undefined);
    } catch (error) {
      if (error instanceof Error) setCredentialError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-5" aria-labelledby="instances-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading} id="instances-heading" tabIndex={-1} className="text-xl font-semibold">{t("Instances")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {workspace.credentialMode === "legacy" && (
            <Button variant="outline" size="sm" disabled={locked} onClick={() => {
              setCredentialError("");
              setCredentialAction({ kind: "enable", run: workspace.prepareEnableProfileCredentials() });
            }}>{t("Enable per-instance credentials")}</Button>
          )}
          {workspace.hasSavedCredentials && (
            <Button variant="outline" size="sm" disabled={locked} onClick={() => {
              setCredentialError("");
              setCredentialAction({ kind: "forget-all" });
            }}>{t("Forget all saved credentials")}</Button>
          )}
          <ToggleGroup type="single" value={layout} onValueChange={(value) => value && setLayout(value)} aria-label={t("Instance layout")} variant="outline" size="sm">
            <ToggleGroupItem value="list" aria-label={t("Instance list view")}><List aria-hidden="true" /></ToggleGroupItem>
            <ToggleGroupItem value="cards" aria-label={t("Instance card view")}><LayoutGrid aria-hidden="true" /></ToggleGroupItem>
          </ToggleGroup>
          <Button ref={addButton} disabled={locked || profiles.length >= PROFILE_LIMIT} onClick={() => open({ kind: "edit" })}>
            <Plus data-icon="inline-start" /> {t("Add instance")}
          </Button>
        </div>
      </div>
      {profiles.length >= PROFILE_LIMIT && <p className="text-sm text-muted-foreground">{t("Instance limit reached ({count}).", { count: PROFILE_LIMIT })}</p>}
      {error && !editor && <Notice title="Instance update failed">{error}</Notice>}
      {workspace.credentialMode === "per-profile" && workspace.storageError && (
        <Notice title={t("Settings not persisted")}>{t(workspace.storageError)}</Notice>
      )}
      <ul aria-label={t("Instances")} className={cn("grid gap-3", layout === "cards" && "sm:grid-cols-2")}>
        {profiles.map((item, index) => {
          const active = item.id === profile.id;
          const phase = active ? snapshot.phase : "disconnected";
          const canSelect = !active || phase === "disconnected" || phase === "error";
          return (
            <li key={item.id} className="min-w-0">
              <Card>
                <CardContent className={cn("grid gap-3", layout === "list" && "sm:grid-cols-[minmax(0,1fr)_auto]")}>
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="min-w-0 text-base font-medium break-all">{item.name}</h2>
                      {item.favorite && <Star className="size-4 fill-current text-muted-foreground" role="img" aria-label={t("Favorite")} />}
                      {item.id === defaultInstanceId && <Badge variant="secondary">{t("Default instance")}</Badge>}
                      {item.group && <Badge variant="outline" className="h-auto max-w-full whitespace-normal break-all">{item.group}</Badge>}
                    </div>
                    <p className="text-sm break-all text-muted-foreground">{item.endpoint}</p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>{t(statusLabels[phase])}</span>
                      {(item.coreVersion || item.apiVersion !== undefined) && (
                        <span>sing-box {item.coreVersion ?? "—"} · API {item.apiVersion ?? "—"}</span>
                      )}
                      {item.lastConnected !== undefined && <span>{t("Last connected {time}", { time: new Date(item.lastConnected).toLocaleString(workspace.language) })}</span>}
                    </div>
                    {item.tags?.length ? (
                      <ul aria-label={t("Tags")} className="flex flex-wrap gap-1">
                        {item.tags.map((tag) => <li key={tag} className="max-w-full"><Badge variant="outline" className="h-auto max-w-full whitespace-normal break-all">{tag}</Badge></li>)}
                      </ul>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-start gap-2">
                    {canSelect && (
                      <Button size="sm" variant="outline" disabled={locked} onClick={() => {
                        workspace.selectProfile(item.id);
                        location.hash = "";
                      }}>
                        {t("Use instance")}
                      </Button>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon-sm" id={`manage-instance-${item.id}`} aria-label={t("Manage {name}", { name: item.name })} disabled={locked}>
                          <Ellipsis aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
                        if (editor?.profile?.id === item.id) event.preventDefault();
                      }}>
                        <DropdownMenuItem onSelect={() => {
                          open({ kind: "edit", profile: item }, document.getElementById(`manage-instance-${item.id}`));
                        }}>{t("Edit instance")}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void change(() => workspace.setInstanceFavorite(item.id, !item.favorite))}>
                          {t(item.favorite ? "Remove favorite" : "Add favorite")}
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={item.id === defaultInstanceId} onSelect={() => void change(() => workspace.setDefaultInstance(item.id))}>
                          {t("Make default")}
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={index === 0} onSelect={() => void change(() => workspace.moveInstance(item.id, -1))}>{t("Move earlier")}</DropdownMenuItem>
                        <DropdownMenuItem disabled={index === profiles.length - 1} onSelect={() => void change(() => workspace.moveInstance(item.id, 1))}>{t("Move later")}</DropdownMenuItem>
                        {workspace.savedCredentialProfiles.includes(item.id) && (
                          <DropdownMenuItem onSelect={() => void change(() => workspace.forgetProfileCredential(item))}>{t("Forget saved credential")}</DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => {
                          open({ kind: "remove", profile: item }, document.getElementById(`manage-instance-${item.id}`));
                        }}>{t("Remove instance")}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>
      <ForegroundOverviewPanel locked={locked} />
      <Dialog open={credentialAction !== undefined} onOpenChange={(open) => {
        if (!open && !busy) setCredentialAction(undefined);
      }}>
        <DialogContent closeLabel={t("Close")} className="max-h-[calc(100dvh-2rem)] overflow-y-auto" onCloseAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}>
          <DialogHeader>
            <DialogTitle>{t(credentialAction?.kind === "enable" ? "Enable per-instance credentials" : "Forget all saved credentials")}</DialogTitle>
            <DialogDescription>{t(credentialAction?.kind === "enable"
              ? "Move the existing saved credential if there is one. This closes the workspace. Older dashboard versions will need manual connection."
              : "Remove every saved credential for this site. Enter a Bearer token to connect again.")}</DialogDescription>
          </DialogHeader>
          {credentialError && <p role="alert" className="text-destructive">{t(credentialError)}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setCredentialAction(undefined)}>{t("Cancel")}</Button>
            <Button variant={credentialAction?.kind === "enable" ? "default" : "destructive"} disabled={busy} onClick={() => void confirmCredentialAction()}>
              {t(credentialAction?.kind === "enable" ? "Enable and migrate" : "Forget all saved credentials")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={editor !== undefined} onOpenChange={(open) => {
        if (!open && !busy) {
          setError("");
          setEditor(undefined);
        }
      }}>
        <DialogContent closeLabel={t("Close")} className="max-h-[calc(100dvh-2rem)] overflow-y-auto" onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = lastAction.current;
          if (trigger?.isConnected && !trigger.matches(":disabled")) trigger.focus();
          else heading.current?.focus();
        }}>
          {editor?.kind === "edit" ? (
            <>
              <DialogHeader>
                <DialogTitle>{t(current ? "Edit instance" : "Add instance")}</DialogTitle>
                <DialogDescription>{t(current
                  ? "Changing the API endpoint requires a fresh connection and forgets its saved credential."
                  : "Save the instance details, then enter its Bearer token when connecting.")}</DialogDescription>
              </DialogHeader>
              <form key={current?.id ?? "new"} className="grid gap-4" onSubmit={(event) => void save(event)}>
                <FieldGroup>
                  <Field><FieldLabel htmlFor="instance-name">{t("Instance name")}</FieldLabel><Input id="instance-name" name="name" defaultValue={current?.name} required maxLength={80} disabled={busy} /></Field>
                  <Field><FieldLabel htmlFor="instance-endpoint">{t("API endpoint")}</FieldLabel><Input id="instance-endpoint" name="endpoint" type="url" defaultValue={current?.endpoint} required disabled={busy} /></Field>
                  <Field><FieldLabel htmlFor="instance-group">{t("Group")}</FieldLabel><Input id="instance-group" name="group" defaultValue={current?.group} maxLength={80} disabled={busy} /></Field>
                  <Field><FieldLabel htmlFor="instance-tags">{t("Tags (comma-separated)")}</FieldLabel><Input id="instance-tags" name="tags" defaultValue={current?.tags?.join(", ")} maxLength={640} disabled={busy} /></Field>
                </FieldGroup>
                {error && <Notice title="Instance update failed">{error}</Notice>}
                <DialogFooter>
                  <DialogClose asChild><Button variant="outline" type="button" disabled={busy}>{t("Cancel")}</Button></DialogClose>
                  <Button type="submit" disabled={busy || locked}>{t("Save instance")}</Button>
                </DialogFooter>
              </form>
            </>
          ) : editor?.kind === "remove" ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("Remove instance")}</DialogTitle>
                <DialogDescription>{t("Remove {name} and its saved credential from this browser?", { name: editor.profile.name })}</DialogDescription>
              </DialogHeader>
              {error && <Notice title="Instance update failed">{error}</Notice>}
              <DialogFooter>
                <DialogClose asChild><Button variant="outline" disabled={busy}>{t("Cancel")}</Button></DialogClose>
                <Button variant="destructive" disabled={busy || locked} onClick={() => void remove()}>{t("Remove instance")}</Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

import { useEffect, useRef, useState, type FormEvent } from "react";
import { LoaderCircle, ShieldCheck } from "lucide-react";
import { normalizeBearerToken, redactSecret, validateEndpoint } from "@/api/client";
import { assertCompatible, CompatibilityError } from "@/api/state";
import { describeError } from "@/api/errors";
import { useWorkspace } from "@/app/context";
import { Notice } from "@/components/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Field,
  FieldDescription,
  FieldContent,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";

export function ConnectionForm() {
  const workspace = useWorkspace();
  const { profile, profiles, probeProfile, saveProfile, t } = workspace;
  const native = profile.mode === "native" ? profile : profiles[0];
  const binding = profiles.find(({ id }) => id === native.id) ?? native;
  const [endpoint, setEndpoint] = useState(native.endpoint),
    [token, setToken] = useState(""),
    [remember, setRemember] = useState(false);
  const [profileEndpoint, setProfileEndpoint] = useState(native.endpoint);
  if (profileEndpoint !== native.endpoint) {
    setProfileEndpoint(native.endpoint);
    setEndpoint(native.endpoint);
  }
  const [authenticationFailed, setAuthenticationFailed] = useState(false);
  const rejected = !!workspace.snapshot.authenticationFailed;
  if (authenticationFailed !== rejected) {
    setAuthenticationFailed(rejected);
    if (rejected) setToken("");
  }
  const [testing, setTesting] = useState(false),
    [message, setMessage] = useState<string | { version: string; api: number }>(
      "",
    ),
    [invalid, setInvalid] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function cancel() {
    request.current?.abort();
    setTesting(false);
    setMessage("");
    if (testing) return;
    setToken("");
    setRemember(false);
    workspace.disconnect();
  }
  function validate() {
    return validateEndpoint(endpoint.trim());
  }
  function save(event: FormEvent) {
    event.preventDefault();
    try {
      const clean = validate();
      setInvalid(false);
      saveProfile(binding, clean, token, remember);
    } catch (error) {
      setInvalid(true);
      setMessage(error instanceof Error ? error.message : "Invalid profile.");
    }
  }
  async function test() {
    let clean: string;
    try {
      clean = validate();
      setInvalid(false);
    } catch (error) {
      setInvalid(true);
      setMessage(error instanceof Error ? error.message : "Invalid profile.");
      return;
    }
    request.current?.abort();
    const scope = new AbortController();
    request.current = scope;
    setTesting(true);
    setMessage("");
    try {
      const version = await probeProfile(binding, clean, token, scope.signal);
      if (!version || scope.signal.aborted) return;
      assertCompatible(version);
      setMessage({
        version: redactSecret(version.version, normalizeBearerToken(token)),
        api: version.apiVersion,
      });
    } catch (error) {
      if (!scope.signal.aborted)
        setMessage(
          error instanceof CompatibilityError
            ? error.message
            : describeError(error),
        );
    } finally {
      if (!scope.signal.aborted) setTesting(false);
    }
  }
  const busy =
    testing ||
    workspace.restoring ||
    ["connecting", "reconnecting"].includes(workspace.snapshot.phase);
  return (
    <form onSubmit={save}>
      <FieldGroup>
        <Field data-invalid={invalid}>
          <FieldLabel htmlFor="endpoint">{t("API endpoint")}</FieldLabel>
          <Input
            id="endpoint"
            type="url"
            value={endpoint}
            required
            aria-invalid={invalid}
            placeholder={t("https://your-instance.example")}
            onChange={(e) => setEndpoint(e.target.value)}
            disabled={busy}
          />
          <FieldDescription>
            {t(
              "Listener origin or reverse-proxy API prefix. Do not include /dashboard/.",
            )}
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="token">{t("Bearer token")}</FieldLabel>
          <Input
            id="token"
            type="password"
            value={busy ? "" : token}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setToken(e.target.value)}
            disabled={busy}
          />
        </Field>
        {workspace.credentialMode !== "unavailable" && (
          <Field orientation="horizontal">
            <Switch
              id="remember-connection"
              checked={remember}
              onCheckedChange={setRemember}
              disabled={busy}
              aria-describedby="remember-connection-description"
            />
            <FieldContent>
              <FieldLabel htmlFor="remember-connection">
                {t("Remember this device")}
              </FieldLabel>
              <FieldDescription id="remember-connection-description">
                {t(
                  workspace.credentialMode === "per-profile"
                    ? "Save this instance’s credential and use it to reconnect automatically. Only the last remembered instance opens at startup. Pages on this site can access saved tokens. Use trusted devices and websites."
                    : "Reconnect automatically. Remembering this connection replaces any other remembered connection. Pages on this site can access the saved token. Only enable on trusted devices and websites.",
                )}
              </FieldDescription>
            </FieldContent>
          </Field>
        )}
        <div className="security-note">
          <ShieldCheck />
          <p>
            {t(
              "Local instances can use http://127.0.0.1:9090. Allow this site’s local-network permission and API CORS origin. Use HTTPS for remote instances.",
            )}
          </p>
        </div>
        <div className="button-row">
          {workspace.savedCredentialProfiles.includes(binding.id) && (
            <Button type="button" variant="outline" disabled={busy || endpoint.trim() !== binding.endpoint || token !== ""} onClick={() => workspace.useSavedCredential(binding)}>
              {t("Use saved credential")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void test()}
          >
            {testing && (
              <LoaderCircle className="spin" data-icon="inline-start" />
            )}
            {t(testing ? "Testing…" : "Test connection")}
          </Button>
          <Button type="submit" disabled={busy}>
            {t(busy ? "Connecting…" : "Connect")}
          </Button>
        </div>
        {(busy || workspace.restoredConnection) && (
          <Button
            type="button"
            variant="ghost"
            onClick={busy ? cancel : workspace.forgetSavedConnection}
          >
            {t(busy ? "Cancel connection" : "Forget saved connection")}
          </Button>
        )}
        {workspace.snapshot.error && (
          <Notice title={t("Connection failed")}>
            {t(workspace.snapshot.error)}
          </Notice>
        )}
        {message && (
          <p className="form-message" role="status">
            {typeof message === "string"
              ? t(message)
              : t(
                  "Connection verified: sing-box {version} · API {api}.",
                  message,
                )}
          </p>
        )}
        {workspace.storageError && (
          <Notice title={t("Settings not persisted")}>
            {t(workspace.storageError)}
          </Notice>
        )}
      </FieldGroup>
    </form>
  );
}

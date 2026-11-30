import {
  useCallback,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createNativeClient } from "@/api/client";
import { InstanceSession } from "@/api/session";
import { createMockClient, MockControl } from "@/mocks/client";
import {
  loadProfiles,
  readStoredProfiles,
  saveProfiles,
  defaultProfile,
  ensureProfileEndpointRevision,
  hasPerProfileRoster,
  mockProfile,
  perProfileStorageKey,
  PROFILE_LIMIT,
  sameProfileBinding,
  updateProfileDetails,
  withProfileEndpoint,
  type Profile,
  type ProfileDetails,
  type ProfileStorageMode,
} from "@/features/instances/profiles";
import {
  canRememberConnection,
  claimRememberedConnection,
  discardUncommittedConnection,
  finishForgettingConnection,
  getRememberedSelection,
  hasUnfinishedRevocation,
  markConnectionRevoked,
  rememberConnection,
  restoreConnection,
  revokeConfirmedRestore,
  revokeCurrentRememberedConnectionUnderLock,
  revokeProfileConnection,
  revokeRememberedConnection,
  startRememberedConnection,
  withProfileStorageLock,
  type RememberedSelection,
} from "@/features/instances/remembered-connection";
import {
  credentialVaultChangeKey,
  enableCredentialVault,
  forgetAllVaultCredentialsIfEnabledUnderLock,
  forgetVaultCredential,
  forgetVaultProfileUnderLock,
  isCredentialVaultStorageChange,
  markOwnedLegacyCredentialRevoked,
  markVaultCredentialRevoked,
  queueVaultCredentialRevocation,
  readCredentialStorageMode,
  readCredentialStorageModeHint,
  readCredentialVault,
  readCredentialVaultAfterLock,
  rememberVaultCredential,
  reserveVaultCredentialUnderLock,
  restoreVaultCredential,
  revokeOwnedLegacyCredential,
  startVaultCredential,
  type VaultReference,
  type VaultState,
} from "@/features/instances/credential-vault";
import { sampleInactiveInstance, type InstanceOverviewResult } from "@/features/instances/foreground-overview";
import { WorkspaceContext } from "./context";
import { loadDefaultWorkspacePage, saveDefaultWorkspacePage, type DefaultWorkspacePage } from "./default-workspace-page";
import {
  loadDisplayPreferences,
  loadSavedOverviewLayout,
  sameOverviewLayout,
  saveDisplayPreference,
  saveDisplayPreferences,
  saveOverviewLayout,
  type DisplayPreferences,
  type SavedOverviewLayout,
} from "./display-preferences";
import { translate } from "@/lib/i18n";

const rememberError =
  "Could not remember this connection. Check your browser’s site data settings.";
const rememberChanged =
  "The saved connection changed before this connection could be remembered. Enable Remember this device on the connection page to retry. If the workspace is open, choose Disconnect first.";
const restoreError =
  "Could not restore the saved connection. Enter your Bearer token and reconnect.";
const authRememberError =
  "The instance rejected the token, so automatic reconnect was disabled. Enter a valid token on the connection page. If the workspace is open, choose Disconnect first.";
const authRecovery =
  "The instance rejected the token. Enter a valid token on the connection page. If the workspace is open, choose Disconnect first.";
const revokeError =
  "Automatic reconnect may still be enabled. Retry forgetting the connection or clear this site’s data.";
const forgetError =
  "Could not forget the saved connection. Clear this site’s data in your browser.";
const storageUnknown =
  "Browser storage could not be checked. A previously saved connection may still reconnect. Clear this site’s data to remove it.";
const instanceStorageError = "Could not save instance settings. Check your browser’s site data settings.";
const instanceCredentialError = "Could not update the saved connection. Check your browser’s site data settings and try again.";
const memoryOnlySettings = "Browser storage is unavailable. Settings are kept only until this page closes.";
const missingInstance = "This instance is no longer available.";
const staleConnection = "The instance endpoint changed. Check the address and enter your Bearer token again.";
const staleRoster = "Saved instance storage changed in another tab. Check the address and enter your Bearer token again.";
const defaultInstanceKey = "singdeck.default-instance.v1";

type ManualConnection = { binding: Profile; storageMode: ProfileStorageMode; memoryOnly: boolean; authority: AbortSignal };
type RememberedConnectionStart = { rememberedId: string };
type TemporaryEndpoint = { binding: Profile; endpoint: string };
type RestoreSelection = RememberedSelection & { vault?: VaultReference; automatic?: boolean };
type CredentialStorage = VaultState | "legacy" | "unavailable";

function readDefaultInstance() {
  try {
    return localStorage.getItem(defaultInstanceKey);
  } catch {
    return null;
  }
}

function resolveDefaultInstance(profiles: Profile[], preference: string | null) {
  return profiles.find(({ id }) => id === preference)?.id ?? profiles[0].id;
}

function newInstanceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function latestRoster(mode: ProfileStorageMode) {
  try {
    const stored = readStoredProfiles(mode);
    return stored.length ? stored : [defaultProfile];
  } catch {
    throw new Error(instanceStorageError);
  }
}

function hasActiveNativeTransport(session: InstanceSession) {
  const phase = session.getSnapshot().phase;
  return session.profile.mode === "native" && phase !== "disconnected" && phase !== "error";
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [profiles, setProfiles] = useState(loadProfiles);
  const [defaultPreference, setDefaultPreference] = useState(readDefaultInstance);
  const defaultInstanceId = resolveDefaultInstance(profiles, defaultPreference);
  const [activeId, setActiveId] = useState(defaultInstanceId);
  const roster = useRef(profiles);
  const activeSession = useRef<InstanceSession>(null);
  const profileStorageMode = useRef<ProfileStorageMode>("legacy");
  const isolatedTemporaryRoster = useRef(false);
  const selected = useRef(activeId);
  const overviewAuthority = useRef<AbortController>(null);
  const invalidateInstanceOverview = useCallback(() => {
    const previous = overviewAuthority.current;
    overviewAuthority.current = null;
    previous?.abort();
  }, []);
  const captureInstanceOverviewAuthority = useCallback(() => {
    overviewAuthority.current ??= new AbortController();
    return overviewAuthority.current.signal;
  }, []);
  const [temporaryEndpoint, setTemporaryEndpoint] = useState<TemporaryEndpoint>();
  const updateRoster = useCallback((next: Profile[]) => {
    if (overviewAuthority.current && roster.current.some((before) =>
      !sameProfileBinding(before, next.find(({ id }) => id === before.id)))) invalidateInstanceOverview();
    roster.current = next;
    setProfiles(next);
  }, [invalidateInstanceOverview]);
  const selectInstance = useCallback((id: string) => {
    if (selected.current !== id) invalidateInstanceOverview();
    selected.current = id;
    setActiveId(id);
  }, [invalidateInstanceOverview]);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [shouldConnect, setShouldConnect] = useState<false | number | RememberedConnectionStart | ManualConnection>(false);
  const [credentialStorage, setCredentialStorage] = useState<CredentialStorage | undefined>(() => canRememberConnection() ? undefined : "legacy");
  const vault = typeof credentialStorage === "object" ? credentialStorage : undefined;
  const [displayedStorageMode, setDisplayedStorageMode] = useState<ProfileStorageMode>("legacy");
  const [restoringSelection, setRestoringSelection] = useState<RestoreSelection | null>(null);
  const restoringId = restoringSelection?.id;
  const [restoredSelection, setRestoredSelection] =
    useState<RestoreSelection>();
  const restoredId = restoredSelection?.id;
  const [disconnecting, setDisconnecting] = useState(false);
  const [remembering, setRemembering] = useState(false);
  const [preparingConnection, setPreparingConnection] = useState(false);
  const restoreAttempt = useRef<{ scope: AbortController; committed: boolean }>(
    null,
  );
  const connectionClaim = useRef<AbortController>(null);
  const restoreOnBoot = useRef(true);
  const credentialRead = useRef(0);
  const credentialRefresh = useRef<{ controller: AbortController; peerChange: boolean }>(null);
  const savedConnection = useRef<{
    id: string;
    profile: Profile;
    claimedHere?: boolean;
    restored?: boolean;
    inVault?: boolean;
    automatic?: boolean;
    pending?: {
      claim: Promise<boolean>;
      controller: AbortController;
      started: boolean;
    };
  }>(null);
  const [storageError, setStorageError] = useState<string>();
  const [connectionFormRevision, setConnectionFormRevision] = useState(0);
  const refreshStaleConnection = useCallback((next: Profile[], id: string, error = staleConnection) => {
    activeSession.current?.disconnect();
    connectionClaim.current?.abort();
    restoreAttempt.current?.scope.abort();
    const saved = savedConnection.current;
    saved?.pending?.controller.abort();
    if (saved?.claimedHere) {
      const discard = saved.inVault ? forgetVaultCredential(saved.profile.id, saved.id) : discardUncommittedConnection(saved.id);
      void discard.catch(() => undefined);
    }
    savedConnection.current = null;
    setPreparingConnection(false);
    setRemembering(false);
    setRestoringSelection(null);
    setShouldConnect(false);
    setTokens({});
    setTemporaryEndpoint(undefined);
    setRestoredSelection(getRememberedSelection() ?? undefined);
    const preference = readDefaultInstance();
    setDefaultPreference(preference);
    updateRoster(next);
    selectInstance(next.some((entry) => entry.id === id) ? id : resolveDefaultInstance(next, preference));
    setConnectionFormRevision((current) => current + 1);
    setStorageError(error);
  }, [selectInstance, updateRoster]);
  const refreshCredentialStorage = useCallback((signal?: AbortSignal, peerChange = false) => {
    const previousRefresh = credentialRefresh.current;
    previousRefresh?.controller.abort();
    const controller = new AbortController();
    const refresh = { controller, peerChange: peerChange || previousRefresh?.peerChange === true };
    credentialRefresh.current = refresh;
    const scope = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const read = ++credentialRead.current;
    const isCurrent = () => !scope.aborted && read === credentialRead.current;
    return readCredentialStorageModeHint(scope).then(async (mode) => {
      if (!isCurrent()) return;
      let current: VaultState | undefined;
      if (mode === "per-profile") {
        try {
          current = await readCredentialVault(scope);
        } catch (error) {
          if (!isCurrent() || !refresh.peerChange || !(error instanceof DOMException) || error.name !== "TimeoutError")
            throw error;
          // Lock release has no storage event. Keep the latest peer observation queued.
          setCredentialStorage("unavailable");
          restoreOnBoot.current = false;
          current = await readCredentialVaultAfterLock(scope);
        }
      }
      if (!isCurrent()) return;
      if (!current && (mode === "per-profile" || profileStorageMode.current === "per-profile"))
        throw new Error(storageUnknown);
      if (current) {
        const modeChanged = profileStorageMode.current === "legacy";
        if (modeChanged) {
          profileStorageMode.current = "per-profile";
          setDisplayedStorageMode("per-profile");
        }
        const latest = current.roster;
        const selectedId = selected.current;
        const previous = roster.current.find(({ id }) => id === selectedId);
        const nextBinding = latest.find(({ id }) => id === selectedId);
        if (!restoreOnBoot.current && previous && !sameProfileBinding(previous, nextBinding)) {
          refreshStaleConnection(latest, selectedId);
        } else {
          updateRoster(latest);
          if (selectedId !== "demo") {
            if (modeChanged) setConnectionFormRevision((current) => current + 1);
            if (!nextBinding) selectInstance(resolveDefaultInstance(latest, readDefaultInstance()));
          }
        }
      }
      setCredentialStorage(current ?? "legacy");
      if (!restoreOnBoot.current) return;
      restoreOnBoot.current = false;
      if (current) {
        if (current.selected) setRestoringSelection({ id: current.selected.id, confirmed: true, vault: current.selected, automatic: true });
      } else {
        setRestoringSelection(getRememberedSelection());
      }
    }).catch(() => {
      if (isCurrent()) {
        if (restoreOnBoot.current) {
          try {
            hasPerProfileRoster();
          } catch {
            isolatedTemporaryRoster.current = true;
            updateRoster([defaultProfile]);
            selectInstance(defaultProfile.id);
          }
        }
        setCredentialStorage("unavailable");
        restoreOnBoot.current = false;
        setStorageError(storageUnknown);
      }
    }).finally(() => {
      if (credentialRefresh.current === refresh) credentialRefresh.current = null;
    });
  }, [refreshStaleConnection, selectInstance, updateRoster]);
  useEffect(() => {
    if (!canRememberConnection()) return;
    const scope = new AbortController();
    void refreshCredentialStorage(scope.signal);
    function onStorage(event: StorageEvent) {
      if (event.key === credentialVaultChangeKey || event.key === null ||
        (event.key === perProfileStorageKey && profileStorageMode.current === "per-profile"))
        void refreshCredentialStorage(scope.signal, true);
    }
    addEventListener("storage", onStorage);
    return () => {
      scope.abort();
      credentialRefresh.current?.controller.abort();
      removeEventListener("storage", onStorage);
    };
  }, [refreshCredentialStorage]);
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === perProfileStorageKey || isCredentialVaultStorageChange(event.key))
        invalidateInstanceOverview();
    }
    addEventListener("storage", onStorage);
    addEventListener(credentialVaultChangeKey, invalidateInstanceOverview);
    return () => {
      removeEventListener("storage", onStorage);
      removeEventListener(credentialVaultChangeKey, invalidateInstanceOverview);
      invalidateInstanceOverview();
    };
  }, [invalidateInstanceOverview]);
  const isolateTemporaryRoster = useCallback(() => {
    if (isolatedTemporaryRoster.current) return true;
    isolatedTemporaryRoster.current = true;
    ++credentialRead.current;
    credentialRefresh.current?.controller.abort();
    profileStorageMode.current = "legacy";
    setDisplayedStorageMode("legacy");
    setCredentialStorage("unavailable");
    refreshStaleConnection([defaultProfile], defaultProfile.id, memoryOnlySettings);
    return false;
  }, [refreshStaleConnection]);
  const admitRosterMode = useCallback(async (expected: ProfileStorageMode, id: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!canRememberConnection()) {
      if (isolatedTemporaryRoster.current) return true;
      try {
        // Without the required primitives, only the separate legacy roster can be written.
        if (profileStorageMode.current === "legacy" && !hasPerProfileRoster()) return expected === "legacy";
      } catch {
        // Continue with a private, temporary roster when the storage mode is unknown.
      }
      return isolateTemporaryRoster();
    }
    let actual: ProfileStorageMode;
    try {
      actual = await readCredentialStorageMode(signal);
      isolatedTemporaryRoster.current = false;
    } catch (error) {
      signal.throwIfAborted();
      let hasVersionedRoster: boolean;
      try {
        hasVersionedRoster = hasPerProfileRoster();
      } catch {
        return isolateTemporaryRoster();
      }
      // A v2 database can only commit after its separate roster has been written.
      if (expected !== "legacy" || hasVersionedRoster) throw error;
      actual = "legacy";
    }
    signal.throwIfAborted();
    if (expected === actual && profileStorageMode.current === actual) return true;
    profileStorageMode.current = actual;
    setDisplayedStorageMode(actual);
    refreshStaleConnection(loadProfiles(actual), id, staleRoster);
    void refreshCredentialStorage();
    return false;
  }, [isolateTemporaryRoster, refreshCredentialStorage, refreshStaleConnection]);
  const admitBinding = useCallback((binding: Profile, memoryOnly: boolean) => {
    let latest: Profile[];
    try {
      latest = isolatedTemporaryRoster.current ? roster.current : latestRoster(profileStorageMode.current);
    } catch (error) {
      if (!memoryOnly) throw error;
      latest = roster.current;
    }
    if (sameProfileBinding(latest.find(({ id }) => id === binding.id), binding)) return true;
    refreshStaleConnection(latest, binding.id);
    return false;
  }, [refreshStaleConnection]);
  const [displayPreferences, setDisplayPreferences] = useState<DisplayPreferences & {
    savedOverviewLayout?: SavedOverviewLayout;
    overviewLayoutMode: "saved" | "unsaved" | "temporary";
  }>(() => {
    const { preferences, savedOverviewLayout } = loadDisplayPreferences();
    return { ...preferences, savedOverviewLayout, overviewLayoutMode: "saved" };
  });
  const { language, theme, overviewLayout, savedOverviewLayout, overviewLayoutMode } = displayPreferences;
  const refreshOverviewLayout = useCallback(() => {
    const saved = loadSavedOverviewLayout();
    if (!saved) return;
    setDisplayPreferences((current) => {
      // Keep this tab's unsaved layout when the user opens Overview again.
      if (current.overviewLayoutMode !== "saved") return current;
      if (current.savedOverviewLayout?.revision === saved.revision &&
          sameOverviewLayout(current.overviewLayout, saved.layout)) return current;
      return { ...current, overviewLayout: saved.layout, savedOverviewLayout: saved };
    });
  }, []);
  function setDisplayPreference<Key extends "theme" | "language">(key: Key, value: DisplayPreferences[Key]) {
    saveDisplayPreference(key, value);
    setDisplayPreferences((current) => ({ ...current, [key]: value }));
  }
  function setOverviewLayout(next: DisplayPreferences["overviewLayout"]) {
    if (overviewLayoutMode === "temporary") {
      // A denied file import applies to this visit, including edits based on it.
      setDisplayPreferences((current) => ({ ...current, overviewLayout: next }));
      return true;
    }
    // The edit was computed from the layout displayed by this render.
    const result = saveOverviewLayout(next, savedOverviewLayout);
    const saved = result.status === "unavailable" ? undefined : result.saved;
    if (result.status === "stale" && !saved) return false;
    setDisplayPreferences((current) => ({
      ...current,
      overviewLayout: saved?.layout ?? next,
      savedOverviewLayout: saved ?? current.savedOverviewLayout,
      overviewLayoutMode: result.status === "unavailable" ? "unsaved" : "saved",
    }));
    return result.status !== "stale";
  }
  function applyDisplayPreferences(preferences: DisplayPreferences) {
    const savedOverviewLayout = saveDisplayPreferences(preferences);
    setDisplayPreferences({
      ...preferences,
      savedOverviewLayout,
      overviewLayoutMode: savedOverviewLayout ? "saved" : "temporary",
    });
    return Boolean(savedOverviewLayout);
  }
  const t = useMemo(() => translate(language), [language]);
  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
    document.title = t("SingDeck · Network workspace");
  }, [language, t]);
  const [defaultWorkspacePage, setDefaultWorkspacePageState] = useState(loadDefaultWorkspacePage);
  function setDefaultWorkspacePage(page: DefaultWorkspacePage) {
    saveDefaultWorkspacePage(page);
    setDefaultWorkspacePageState(page);
  }
  const [mockControl] = useState(() => new MockControl());
  const canonical =
    activeId === "demo"
      ? mockProfile
      : (profiles.find((p) => p.id === activeId) ?? profiles.find((p) => p.id === defaultInstanceId)!);
  const effectiveTemporaryEndpoint = temporaryEndpoint && sameProfileBinding(temporaryEndpoint.binding, canonical)
    ? temporaryEndpoint.endpoint : undefined;
  const profile = useMemo(() => effectiveTemporaryEndpoint === undefined ? canonical : {
    ...canonical,
    endpoint: effectiveTemporaryEndpoint,
    tls: effectiveTemporaryEndpoint.startsWith("https:"),
    apiVersion: undefined,
    coreVersion: undefined,
    lastConnected: undefined,
  }, [canonical, effectiveTemporaryEndpoint]);
  const { id: profileId, mode, endpoint, endpointRevision, tls, preferences: { autoReconnect, intervalMs, windowSeconds } } = profile;
  const token = tokens[profile.id] ?? "";
  const session = useMemo(
    () =>
      new InstanceSession(
        mode === "mock"
          ? createMockClient(mockControl)
          : createNativeClient(endpoint, token),
        { ...defaultProfile, id: profileId, mode, endpoint, endpointRevision, tls, preferences: { autoReconnect, intervalMs, windowSeconds } },
        token,
      ),
    [profileId, mode, endpoint, endpointRevision, tls, autoReconnect, intervalMs, windowSeconds, token, mockControl],
  );
  useLayoutEffect(() => {
    activeSession.current = session;
    let active = hasActiveNativeTransport(session);
    const unsubscribe = session.subscribe(() => {
      const next = hasActiveNativeTransport(session);
      if (active === next) return;
      active = next;
      invalidateInstanceOverview();
    });
    return () => {
      unsubscribe();
      invalidateInstanceOverview();
    };
  }, [session, invalidateInstanceOverview]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    if (!shouldConnect) return session.disconnect;
    if (typeof shouldConnect === "number") {
      if (mode === "mock") session.connect();
      return session.disconnect;
    }
    if ("binding" in shouldConnect) {
      const scope = new AbortController();
      const authority = AbortSignal.any([scope.signal, shouldConnect.authority]);
      const start = async (signal: AbortSignal) => {
        signal.throwIfAborted();
        if (!await admitRosterMode(shouldConnect.storageMode, shouldConnect.binding.id, signal)) return;
        if (!admitBinding(shouldConnect.binding, shouldConnect.memoryOnly)) return;
        session.connect();
        setPreparingConnection(false);
      };
      void withProfileStorageLock(start, authority).catch(() => {
        if (authority.aborted) return;
        setPreparingConnection(false);
        setShouldConnect(false);
        setTokens({});
        setStorageError(instanceStorageError);
      });
      return () => {
        scope.abort();
        session.disconnect();
      };
    }
    const saved = savedConnection.current;
    if (saved?.id !== shouldConnect.rememberedId) return session.disconnect;

    const scope = new AbortController();
    const cancelRestore = () => {
      if (scope.signal.aborted || savedConnection.current !== saved) return;
      savedConnection.current = null;
      setRestoringSelection(null);
      setPreparingConnection(false);
      setShouldConnect(false);
      setTokens({});
      const latest = loadProfiles(profileStorageMode.current);
      updateRoster(latest);
      selectInstance(latest.find(({ id }) => id === saved.profile.id)?.id ?? resolveDefaultInstance(latest, readDefaultInstance()));
      setRestoredSelection(saved.inVault ? undefined : getRememberedSelection() ?? undefined);
      setConnectionFormRevision((current) => current + 1);
      setStorageError(restoreError);
    };
    if (!sameProfileBinding(saved.profile, { id: profileId, endpoint, endpointRevision })) {
      cancelRestore();
      return session.disconnect;
    }
    const startSaved = saved.inVault ? startVaultCredential : startRememberedConnection;
    void startSaved(
      saved.id,
      saved.profile,
      () => {
        if (savedConnection.current === saved) {
          saved.restored = false;
          session.connect();
          setRestoringSelection(null);
          setPreparingConnection(false);
        }
      },
      scope.signal,
      saved.automatic,
    ).then((started) => {
      if (!started) cancelRestore();
    }, cancelRestore);
    return () => {
      scope.abort();
      session.disconnect();
    };
  }, [session, shouldConnect, updateRoster, selectInstance, admitBinding, admitRosterMode, profileId, mode, endpoint, endpointRevision]);
  useEffect(() => {
    if (credentialStorage !== "legacy") return;
    const revoked = hasUnfinishedRevocation();
    if (!revoked && !getRememberedSelection()) return;
    const scope = new AbortController();
    void withProfileStorageLock(readCredentialStorageMode, scope.signal)
      .then((mode) => {
        if (mode === "legacy" && !scope.signal.aborted) return finishForgettingConnection();
      })
      .catch(() => {
        if (!scope.signal.aborted && revoked && hasUnfinishedRevocation())
          setStorageError((error) => error ?? forgetError);
      });
    return () => scope.abort();
  }, [credentialStorage]);
  useEffect(() => {
    if (!restoringSelection) return;
    const scope = new AbortController();
    const attempt = { scope, committed: false };
    let starting = false;
    restoreAttempt.current = attempt;
    const vaultReference = restoringSelection.vault;
    if (vaultReference) attempt.committed = true;
    const restore = vaultReference
      ? restoreVaultCredential(vaultReference, scope.signal)
      : restoreConnection(roster.current, restoringSelection, scope.signal, () => { attempt.committed = true; });
    void restore
      .then((saved) => {
        if (scope.signal.aborted) return;
        if (!saved) {
          const selection = vaultReference ? null : getRememberedSelection();
          if (selection?.id === restoringSelection.id)
            setRestoredSelection(selection);
          return;
        }
        starting = true;
        if (vaultReference) updateRoster(loadProfiles("per-profile"));
        savedConnection.current = {
          id: saved.id,
          profile: saved.profile,
          restored: true,
          inVault: Boolean(vaultReference),
          automatic: restoringSelection.automatic,
        };
        setRestoredSelection({ id: saved.id, confirmed: true, vault: vaultReference });
        selectInstance(saved.profile.id);
        setTokens({ [saved.profile.id]: saved.token });
        setShouldConnect({ rememberedId: saved.id });
      })
      .catch(() => {
        if (scope.signal.aborted) return;
        const latest = loadProfiles(profileStorageMode.current);
        setRestoringSelection(null);
        updateRoster(latest);
        selectInstance(resolveDefaultInstance(latest, readDefaultInstance()));
        setRestoredSelection({
          id: restoringSelection.id,
          confirmed: restoringSelection.confirmed || attempt.committed,
          vault: vaultReference,
        });
        setStorageError(restoreError);
      })
      .finally(() => {
        if (!scope.signal.aborted && !starting) setRestoringSelection(null);
      });
    return () => scope.abort();
  }, [restoringSelection, updateRoster, selectInstance]);
  useLayoutEffect(() => {
    const saved = savedConnection.current;
    if (!saved || !sameProfileBinding(saved.profile, profile)) return;
    if (snapshot.authenticationFailed) {
      saved.pending?.controller.abort();
      if (saved.inVault) {
        const marked = markVaultCredentialRevoked(saved.id);
        void forgetVaultCredential(saved.profile.id, saved.id).then(() => {
          if (savedConnection.current === saved) setStorageError(authRecovery);
        }, async () => {
          if (savedConnection.current === saved) setStorageError(marked ? forgetError : revokeError);
          await queueVaultCredentialRevocation(saved.profile.id, saved.id).then(() => {
            if (savedConnection.current === saved) setStorageError(authRecovery);
          }).catch(() => undefined);
        }).finally(() => {
          setRestoredSelection((current) => current?.id === saved.id ? undefined : current);
          void refreshCredentialStorage();
        });
        return;
      }
      const revoked = markOwnedLegacyCredentialRevoked(saved.id);
      const recoveryNotice = () =>
        getRememberedSelection() ? authRecovery : authRememberError;
      void revokeOwnedLegacyCredential(saved.profile, saved.id)
        .catch(() => {
          if (savedConnection.current === saved) {
            if (!revoked) {
              setRestoredSelection(
                (current) => current ?? { id: saved.id, confirmed: true },
              );
              setStorageError(revokeError);
            } else {
              setStorageError(recoveryNotice());
            }
          }
          return revokeOwnedLegacyCredential(saved.profile, saved.id, true);
        })
        .then((mode) => {
          setRestoredSelection((current) =>
            current?.id === saved.id ? undefined : current,
          );
          if (mode === "per-profile") {
            if (savedConnection.current === saved) setStorageError(authRecovery);
            return refreshCredentialStorage();
          }
          if (savedConnection.current === saved)
            setStorageError(recoveryNotice());
          return finishForgettingConnection().catch(() => {
            if (savedConnection.current === saved && hasUnfinishedRevocation())
              setStorageError(forgetError);
          });
        })
        .catch(() => {
          if (savedConnection.current === saved)
            setStorageError(revoked ? forgetError : revokeError);
        });
      return;
    }
    const pending = saved.pending;
    if (snapshot.phase !== "connected" || !pending || pending.started) return;
    const { signal } = pending.controller;
    if (signal.aborted) return;
    pending.started = true;
    void pending.claim
      .then((claimed) => {
        if (claimed)
          return saved.inVault
            ? rememberVaultCredential(saved.id, profile, token, signal)
            : rememberConnection(saved.id, profile, token, signal);
      })
      .then((remembered) => {
        if (savedConnection.current !== saved || signal.aborted) return;
        if (remembered === false) setStorageError(rememberChanged);
        if (remembered === true && (saved.inVault || !hasUnfinishedRevocation())) {
          setStorageError((error) =>
            error === forgetError ? undefined : error,
          );
        }
      })
      .catch(() => {
        if (savedConnection.current === saved && !signal.aborted)
          setStorageError(rememberError);
      })
      .finally(() => {
        saved.pending = undefined;
        if (savedConnection.current === saved) setRemembering(false);
        if (saved.inVault) void refreshCredentialStorage();
      });
  }, [profile, snapshot.authenticationFailed, snapshot.phase, token, refreshCredentialStorage]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.classList.toggle(
        "dark",
        theme === "dark" || (theme === "system" && media.matches),
      );
      document.documentElement.style.colorScheme =
        theme === "system" ? (media.matches ? "dark" : "light") : theme;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  useEffect(() => {
    const version = snapshot.version;
    if (snapshot.phase !== "connected" || !version || mode !== "native" || effectiveTemporaryEndpoint !== undefined ||
      selected.current !== profileId || activeSession.current !== session)
      return;
    const coreVersion = session.redactText(version.version) === version.version ? version.version : undefined;
    const metadata = { apiVersion: version.apiVersion, coreVersion, lastConnected: Date.now() };
    const binding = { id: profileId, endpoint, endpointRevision };
    const recordMetadata = (list: Profile[]) => list.map((entry) =>
      sameProfileBinding(entry, binding) ? { ...entry, ...metadata } : entry);
    updateRoster(recordMetadata(roster.current));
    const scope = new AbortController();
    void withProfileStorageLock((signal) => {
      signal.throwIfAborted();
      if (selected.current !== profileId || activeSession.current !== session) return;
      const storageMode = profileStorageMode.current;
      if (isolatedTemporaryRoster.current || (storageMode === "per-profile" && !canRememberConnection())) return;
      const saved = readStoredProfiles(storageMode);
      if (saved.some((entry) => sameProfileBinding(entry, binding)))
        saveProfiles(recordMetadata(saved), storageMode);
    }, scope.signal).catch(() => {
      /* The Settings save path reports storage failure; live connection remains usable. */
    });
    return () => scope.abort();
  }, [snapshot.phase, snapshot.version, mode, effectiveTemporaryEndpoint, profileId, endpoint, endpointRevision, session, updateRoster]);
  function stopPreparingConnection() {
    restoreOnBoot.current = false;
    connectionClaim.current?.abort();
    connectionClaim.current = null;
    restoreAttempt.current?.scope.abort();
    setPreparingConnection(false);
    setRestoringSelection(null);
  }
  function ownedRememberedId(profileId: string, endpoint?: string) {
    const saved = savedConnection.current;
    return saved?.profile.id === profileId && (endpoint === undefined || saved.profile.endpoint === endpoint)
      ? saved.id
      : undefined;
  }
  function switchInstance(id: string) {
    stopPreparingConnection();
    const saved = savedConnection.current;
    saved?.pending?.controller.abort();
    if (saved?.claimedHere && saved.inVault && saved.pending) {
      void forgetVaultCredential(saved.profile.id, saved.id).then(() => refreshCredentialStorage()).catch(() => undefined);
    } else if (saved?.claimedHere && !saved.inVault) {
      void discardUncommittedConnection(saved.id).then((discarded) => {
        if (discarded) clearRevokedSelection(saved.id);
      }).catch(() => {
        // Leave the selection alone when IndexedDB cannot prove it was abandoned.
      });
    }
    savedConnection.current = null;
    setRemembering(false);
    activeSession.current?.disconnect();
    mockControl.reset();
    setTokens({});
    setTemporaryEndpoint(undefined);
    selectInstance(id);
    setShouldConnect(id === "demo" ? 1 : false);
  }
  function requireInstance(id: string, entries = roster.current) {
    const instance = entries.find((entry) => entry.id === id);
    if (!instance) throw new Error(missingInstance);
    return instance;
  }
  function editRoster<T>(update: (previous: Profile[], signal: AbortSignal) => T | Promise<T>) {
    return withProfileStorageLock(async (signal) => {
      signal.throwIfAborted();
      if (!await admitRosterMode(displayedStorageMode, selected.current, signal)) throw new Error(staleRoster);
      if (isolatedTemporaryRoster.current) throw new Error(memoryOnlySettings);
      return update(latestRoster(profileStorageMode.current), signal);
    }).catch((error: unknown) => {
      if (error instanceof DOMException) throw new Error(instanceStorageError);
      throw error;
    });
  }
  function storeRoster(next: Profile[], previous: Profile[]) {
    try {
      if (profileStorageMode.current === "per-profile" && !canRememberConnection()) throw new Error(instanceStorageError);
      let preference = localStorage.getItem(defaultInstanceKey);
      const effectiveDefault = resolveDefaultInstance(previous, preference);
      if (next[0].id !== effectiveDefault && next.some(({ id }) => id === effectiveDefault) && preference !== effectiveDefault) {
        localStorage.setItem(defaultInstanceKey, effectiveDefault);
        preference = effectiveDefault;
      }
      saveProfiles(next, profileStorageMode.current);
      return preference;
    } catch {
      throw new Error(instanceStorageError);
    }
  }
  function publishRoster(next: Profile[], preference: string | null) {
    const active = roster.current.find((entry) => entry.id === selected.current);
    const changed = next.find((entry) => entry.id === selected.current);
    if (active && !sameProfileBinding(active, changed))
      switchInstance(changed?.id ?? resolveDefaultInstance(next, preference));
    setDefaultPreference(preference);
    updateRoster(next);
  }
  function clearRevokedSelection(revokedId?: string) {
    if (!revokedId) return;
    setRestoredSelection((current) => current?.id === revokedId ? undefined : current);
    void finishForgettingConnection().catch(() => {
      if (hasUnfinishedRevocation()) setStorageError((current) => current ?? forgetError);
    });
  }
  async function storeBoundRoster(
    profile: Profile, next: Profile[], previous: Profile[], signal: AbortSignal, nextEndpoint?: string,
  ) {
    let preference: string | null = null;
    try {
      if (profileStorageMode.current === "per-profile") {
        preference = storeRoster(next, previous);
        try {
          await forgetVaultProfileUnderLock(profile.id, signal);
        } catch (error) {
          saveProfiles(previous, "per-profile");
          throw error;
        }
        void refreshCredentialStorage();
        return preference;
      }
      const revokedId = await revokeProfileConnection(profile.id, {
        ownedId: ownedRememberedId(profile.id, profile.endpoint), endpoint: profile.endpoint, nextEndpoint,
      }, signal, () => {
        preference = storeRoster(next, previous);
        return () => saveProfiles(previous);
      });
      clearRevokedSelection(revokedId);
      return preference;
    } catch (error) {
      if (error instanceof Error && error.message === instanceStorageError) throw error;
      // eslint-disable-next-line preserve-caught-error -- Keep storage exception details inside the provider.
      throw new Error(instanceCredentialError);
    }
  }
  function saveInstance(details: ProfileDetails, expected?: Profile) {
    const id = expected?.id;
    return editRoster(async (previous, signal) => {
      if (id === undefined && previous.length >= PROFILE_LIMIT)
        throw new Error("You can save up to 20 instances.");
      const before = id === undefined ? { ...defaultProfile, id: newInstanceId() } : requireInstance(id, previous);
      if (expected && !sameProfileBinding(expected, before)) throw new Error(missingInstance);
      const instance = updateProfileDetails(before, details);
      const next = id === undefined ? [...previous, instance] : previous.map((entry) => entry.id === id ? instance : entry);
      const preference = expected && !sameProfileBinding(before, instance)
        ? await storeBoundRoster(before, next, previous, signal, instance.endpoint)
        : storeRoster(next, previous);
      publishRoster(next, preference);
      return instance.id;
    });
  }
  function removeInstance(expected: Profile) {
    const { id } = expected;
    return editRoster(async (previous, signal) => {
      const before = requireInstance(id, previous);
      if (!sameProfileBinding(expected, before)) throw new Error(missingInstance);
      const next = previous.filter((entry) => entry.id !== id);
      if (!next.length) next.push({ ...defaultProfile, id: newInstanceId() });
      publishRoster(next, await storeBoundRoster(before, next, previous, signal));
    });
  }
  function setInstanceFavorite(id: string, favorite: boolean) {
    return editRoster((previous) => {
      requireInstance(id, previous);
      const next = previous.map((entry) => entry.id === id ? { ...entry, favorite } : entry);
      publishRoster(next, storeRoster(next, previous));
    });
  }
  function moveInstance(id: string, direction: -1 | 1) {
    return editRoster((previous) => {
      requireInstance(id, previous);
      const next = [...previous];
      const index = next.findIndex((entry) => entry.id === id);
      const target = index + direction;
      if (target < 0 || target >= next.length) return;
      [next[index], next[target]] = [next[target], next[index]];
      publishRoster(next, storeRoster(next, previous));
    });
  }
  function setDefaultInstance(id: string) {
    return editRoster((previous) => {
      requireInstance(id, previous);
      localStorage.setItem(defaultInstanceKey, id);
      publishRoster(previous, id);
    });
  }
  async function probeProfile(binding: Profile, endpoint: string, token: string, signal: AbortSignal) {
    const probe = await withProfileStorageLock(async (lockSignal) => {
      lockSignal.throwIfAborted();
      if (!await admitRosterMode(displayedStorageMode, binding.id, lockSignal)) return;
      if (!admitBinding(binding, true)) return;
      // Keep only dispatch under the roster lock. The RPC owns its own cancellation scope.
      return { response: createNativeClient(endpoint, token).getVersion({}, { signal }) };
    }, signal);
    return probe?.response;
  }
  async function sampleSavedInstance(binding: Profile, signal: AbortSignal): Promise<InstanceOverviewResult> {
    signal.throwIfAborted();
    const reference = vault?.records.find((entry) => entry.profileId === binding.id &&
      entry.endpoint === binding.endpoint && entry.endpointRevision === binding.endpointRevision);
    if (!reference) return { kind: "unavailable" };
    const scope = AbortSignal.any([signal, captureInstanceOverviewAuthority()]);
    const origin = new URL(reference.endpoint).origin;
    return sampleInactiveInstance(reference, () => {
      const current = activeSession.current;
      if (!current || !hasActiveNativeTransport(current)) return;
      if (current.profile.id === binding.id) return "unavailable";
      if (new URL(current.profile.endpoint).origin === origin) return "deferred";
    }, scope);
  }
  function saveProfile(binding: Profile, requestedEndpoint: string, token: string, remember: boolean) {
    const previousSelection = credentialStorage === "legacy" ? getRememberedSelection() ?? undefined : undefined;
    const previousId = previousSelection?.id;
    const previousVaultId = vault?.records.find(({ profileId }) => profileId === binding.id)?.id;
    const ownedId = ownedRememberedId(binding.id);
    stopPreparingConnection();
    setRestoredSelection(previousSelection);
    savedConnection.current?.pending?.controller.abort();
    savedConnection.current = null;
    setRemembering(false);
    const controller = new AbortController();
    connectionClaim.current = controller;
    const finishCleanup = () => {
      void finishForgettingConnection()
        .then(() => {
          if (previousId && getRememberedSelection()?.id !== previousId) {
            setRestoredSelection((current) =>
              current?.id === previousId ? undefined : current,
            );
          }
        })
        .catch(() => {
          if (!controller.signal.aborted && hasUnfinishedRevocation())
            setStorageError((error) => error ?? forgetError);
        });
    };
    async function prepareConnection(signal: AbortSignal, storageWarning?: string) {
      signal.throwIfAborted();
      let previous: Profile[];
      try {
        previous = isolatedTemporaryRoster.current ? roster.current : latestRoster(profileStorageMode.current);
      } catch (error) {
        if (!storageWarning) throw error;
        previous = roster.current;
      }
      const latest = previous.find((entry) => entry.id === binding.id);
      if (!latest || !sameProfileBinding(latest, binding)) {
        refreshStaleConnection(previous, binding.id);
        return;
      }
      const requested = withProfileEndpoint(latest, requestedEndpoint);
      const inVault = profileStorageMode.current === "per-profile";
      const profile = inVault && remember && !storageWarning ? ensureProfileEndpointRevision(requested) : requested;
      const endpointChanged = profile.endpoint !== latest.endpoint;
      const next = previous.map((entry) => entry.id === profile.id ? profile : entry);
      if (!storageWarning) {
        if (endpointChanged) {
          setDefaultPreference(await storeBoundRoster(latest, next, previous, signal, profile.endpoint));
        } else {
          if (!remember && previousVaultId) {
            await forgetVaultProfileUnderLock(profile.id, signal, previousVaultId);
            void refreshCredentialStorage();
          } else if (!remember && previousId) {
            try {
              clearRevokedSelection(await revokeProfileConnection(profile.id, { expectedId: previousId, ownedId }, signal));
            } catch {
              throw new Error(revokeError);
            }
          }
          signal.throwIfAborted();
          setDefaultPreference(storeRoster(next, previous));
        }
      }
      signal.throwIfAborted();
      setStorageError(storageWarning);
      setTemporaryEndpoint(storageWarning && endpointChanged ? { binding: latest, endpoint: profile.endpoint } : undefined);
      const id = !storageWarning && remember && (inVault || credentialStorage === "legacy") ? crypto.randomUUID() : undefined;
      if (id) {
        const claim = inVault
          ? Promise.resolve(await reserveVaultCredentialUnderLock(id, profile, signal).catch(() => {
            if (!controller.signal.aborted) setStorageError(rememberError);
            return false;
          }))
          : claimRememberedConnection(id, controller.signal, profile).then((needsCleanup) => {
          if (!controller.signal.aborted)
            setRestoredSelection((current) => current?.id === previousId ? undefined : current);
          if (needsCleanup) finishCleanup();
          return true;
        }, () => {
          const unfinished = hasUnfinishedRevocation();
          if (unfinished) finishCleanup();
          if (controller.signal.aborted) return false;
          if (unfinished === undefined) setStorageError(storageUnknown);
          else if (getRememberedSelection()) setStorageError(revokeError);
          else setStorageError(rememberError);
          return false;
        });
        savedConnection.current = { id, profile, claimedHere: true, inVault, pending: { claim, controller, started: false } };
        setRemembering(true);
      } else {
        if (credentialStorage === "legacy" && hasUnfinishedRevocation()) finishCleanup();
      }
      signal.throwIfAborted();
      updateRoster(storageWarning ? previous : next);
      setTokens({ [profile.id]: token });
      selectInstance(profile.id);
      setShouldConnect({
        binding: storageWarning ? latest : profile,
        storageMode: displayedStorageMode,
        memoryOnly: Boolean(storageWarning),
        authority: controller.signal,
      });
    }
    function onPrepareFailure(error: unknown) {
      if (controller.signal.aborted) return;
      setPreparingConnection(false);
      if (connectionClaim.current === controller) connectionClaim.current = null;
      setStorageError(error instanceof Error && error.message === instanceStorageError ? instanceStorageError : instanceCredentialError);
    }
    setPreparingConnection(true);
    void withProfileStorageLock(async (signal) => {
      if (!await admitRosterMode(displayedStorageMode, binding.id, signal)) return;
      let storageWarning: string | undefined;
      if (isolatedTemporaryRoster.current) storageWarning = memoryOnlySettings;
      else if (credentialStorage === "unavailable") storageWarning = storageUnknown;
      await prepareConnection(signal, storageWarning);
    }, controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : undefined;
      const warning = message === revokeError || message === instanceCredentialError ? message :
        hasUnfinishedRevocation() === undefined ? storageUnknown : memoryOnlySettings;
      return prepareConnection(controller.signal, warning);
    }).catch(onPrepareFailure);
  }
  function selectProfile(id: string) {
    if (id !== "demo") requireInstance(id);
    if (id === selected.current && !restoringId && activeSession.current?.getSnapshot().phase !== "error") return;
    const remembered = credentialStorage === "legacy" ? getRememberedSelection() ?? undefined : undefined;
    setRestoredSelection((current) => current ?? remembered);
    switchInstance(id);
  }
  function prepareEnableProfileCredentials() {
    const expectedId = getRememberedSelection()?.id;
    return async () => {
      try {
        const state = await enableCredentialVault(expectedId);
        ++credentialRead.current;
        credentialRefresh.current?.controller.abort();
        profileStorageMode.current = "per-profile";
        setDisplayedStorageMode("per-profile");
        const latest = state.roster;
        const preference = readDefaultInstance();
        switchInstance(latest.some(({ id }) => id === selected.current) ? selected.current : resolveDefaultInstance(latest, preference));
        setStorageError(undefined);
        setRestoredSelection(undefined);
        setCredentialStorage(state);
        setDefaultPreference(preference);
        updateRoster(latest);
      } catch {
        void refreshCredentialStorage();
        throw new Error("Could not enable per-instance credentials. Reopen this dialog and try again.");
      }
    };
  }
  const savedCredentialProfiles = (vault?.records ?? []).filter((entry) => profiles.some((item) =>
    sameProfileBinding(item, { id: entry.profileId, endpoint: entry.endpoint, endpointRevision: entry.endpointRevision }),
  )).map(({ profileId }) => profileId);
  function useSavedCredential(binding: Profile) {
    const entry = vault?.records.find(({ profileId, endpoint, endpointRevision }) =>
      sameProfileBinding(binding, { id: profileId, endpoint, endpointRevision }),
    );
    if (!entry || binding.id !== selected.current || disconnecting) return;
    switchInstance(binding.id);
    setStorageError(undefined);
    setConnectionFormRevision((current) => current + 1);
    setRestoringSelection({ id: entry.id, confirmed: true, vault: entry });
  }
  async function forgetProfileCredential(binding: Profile) {
    const entry = vault?.records.find(({ profileId, endpoint, endpointRevision }) =>
      sameProfileBinding(binding, { id: profileId, endpoint, endpointRevision }),
    );
    if (!entry) return;
    try {
      await forgetVaultCredential(binding.id, entry.id);
      if (savedConnection.current?.id === entry.id || restoringSelection?.id === entry.id) switchInstance(binding.id);
      setRestoredSelection((current) => current?.id === entry.id ? undefined : current);
    } catch {
      throw new Error(forgetError);
    } finally {
      void refreshCredentialStorage();
    }
  }
  function forgetSavedConnection(requestedMode: ProfileStorageMode) {
    if (disconnecting) return;
    setDisconnecting(true);
    void withProfileStorageLock(async (signal) => {
      if (!await admitRosterMode(requestedMode, selected.current, signal)) return;
      if (isolatedTemporaryRoster.current) throw new Error(memoryOnlySettings);
      if (requestedMode === "per-profile") {
        if (await forgetAllVaultCredentialsIfEnabledUnderLock(signal)) return true;
        return;
      }
      revokeCurrentRememberedConnectionUnderLock();
      return false;
    }).then((forgotVault) => {
      if (forgotVault === undefined) return;
      switchInstance(resolveDefaultInstance(roster.current, readDefaultInstance()));
      setRestoredSelection(forgotVault ? undefined : getRememberedSelection() ?? undefined);
      setStorageError(undefined);
      if (forgotVault) return refreshCredentialStorage();
      return finishForgettingConnection().catch(() => {
        if (hasUnfinishedRevocation()) setStorageError(forgetError);
      });
    }).catch(() => {
      setRestoredSelection(getRememberedSelection() ?? restoredSelection);
      setStorageError(revokeError);
    }).finally(() => setDisconnecting(false));
  }
  function disconnect() {
    if (disconnecting) return;
    const saved = savedConnection.current;
    if (restoringSelection?.vault && !saved) {
      switchInstance(resolveDefaultInstance(roster.current, readDefaultInstance()));
      return;
    }
    if (saved?.inVault) {
      // Canceling a vault read before it starts does not revoke the restorable record.
      const marked = markVaultCredentialRevoked(saved.id);
      switchInstance(resolveDefaultInstance(roster.current, readDefaultInstance()));
      setDisconnecting(true);
      void forgetVaultCredential(saved.profile.id, saved.id).then(() => setStorageError(undefined), () => {
        const warning = marked ? forgetError : revokeError;
        setStorageError(warning);
        void queueVaultCredentialRevocation(saved.profile.id, saved.id).then(() => {
          setStorageError((current) => current === warning ? undefined : current);
          void refreshCredentialStorage();
        }).catch(() => undefined);
      }).finally(() => {
        setRestoredSelection((current) => current?.id === saved.id ? undefined : current);
        setDisconnecting(false);
        void refreshCredentialStorage();
      });
      return;
    }
    const id = profile.mode === "native" ? (saved?.id ?? restoringId) : undefined;
    const confirmed =
      saved?.id === id ||
      (restoredId === id && restoredSelection?.confirmed) ||
      (restoringId === id &&
        (restoringSelection?.confirmed || restoreAttempt.current?.committed));
    const revoked = !!id && !!confirmed && (saved ? markOwnedLegacyCredentialRevoked(id) : markConnectionRevoked(id));
    const pendingRevoked =
      !saved?.id || saved.id === id || markConnectionRevoked(saved.id);
    if (id) setDisconnecting(true);
    stopPreparingConnection();
    saved?.pending?.controller.abort();
    if (id) setRestoredSelection((current) => current?.id === id ? undefined : current);
    savedConnection.current = null;
    setRemembering(false);
    session.disconnect();
    setShouldConnect(false);
    setTokens({});
    setTemporaryEndpoint(undefined);
    selectInstance(resolveDefaultInstance(roster.current, readDefaultInstance()));
    if (!id) return;

    const revocation = saved ? revokeOwnedLegacyCredential(saved.profile, id) : confirmed
      ? revokeRememberedConnection(id)
      : revokeConfirmedRestore(id);
    const refreshAfterRevocation = (mode: ProfileStorageMode | void) => {
      if (mode === "per-profile") return refreshCredentialStorage();
      void finishForgettingConnection().catch(() => {
        if (hasUnfinishedRevocation()) setStorageError(forgetError);
      });
    };
    void revocation.then((mode) => {
      if (mode !== "per-profile") {
        const selection = getRememberedSelection();
        if (!confirmed && selection?.id === id) setRestoredSelection(selection);
      }
      setStorageError((error) =>
        mode === "per-profile" || error === restoreError || error === authRememberError || error === authRecovery ||
        error === revokeError || error === forgetError ? undefined : error,
      );
      return refreshAfterRevocation(mode);
    }, () => {
      const warning = revoked && pendingRevoked ? forgetError : revokeError;
      setRestoredSelection({ id, confirmed: !!confirmed });
      setStorageError(warning);
      if (saved) {
        void revokeOwnedLegacyCredential(saved.profile, id, true).then((mode) => {
          // A legacy marker alone does not confirm deletion of the encrypted slot.
          if (mode !== "per-profile") return;
          setRestoredSelection((current) => current?.id === id ? undefined : current);
          setStorageError((current) => current === warning ? undefined : current);
          return refreshCredentialStorage();
        }).catch(() => undefined);
      }
    }).finally(() => setDisconnecting(false));
  }
  return (
    <WorkspaceContext
      value={{
        profile,
        profiles,
        defaultInstanceId,
        session,
        snapshot,
        theme,
        language,
        overviewLayout,
        setTheme: (theme) => setDisplayPreference("theme", theme),
        setLanguage: (language) => setDisplayPreference("language", language),
        setOverviewLayout,
        refreshOverviewLayout,
        applyDisplayPreferences,
        defaultWorkspacePage,
        setDefaultWorkspacePage,
        t,
        saveProfile,
        probeProfile,
        captureInstanceOverviewAuthority,
        sampleSavedInstance,
        connectionFormRevision,
        selectProfile,
        saveInstance,
        removeInstance,
        setInstanceFavorite,
        moveInstance,
        setDefaultInstance,
        token,
        restoring: credentialStorage === undefined || !!restoringId || preparingConnection,
        restoredConnection: credentialStorage === "legacy" && !!restoredId,
        disconnecting,
        remembering:
          remembering &&
          snapshot.loaded.status === true &&
          !snapshot.authenticationFailed,
        storageError,
        connect: () => {
          const saved = savedConnection.current;
          if (shouldConnect && typeof shouldConnect === "object") {
            if ("rememberedId" in shouldConnect && (saved?.id !== shouldConnect.rememberedId || saved.restored)) return;
            setPreparingConnection(true);
            setShouldConnect({ ...shouldConnect });
          } else if (shouldConnect) session.connect();
          else setShouldConnect(1);
        },
        disconnect,
        forgetSavedConnection: () => forgetSavedConnection("legacy"),
        forgetAllSavedCredentials: () => forgetSavedConnection("per-profile"),
        credentialMode: vault ? "per-profile" : credentialStorage === "legacy" && canRememberConnection() ? "legacy" : "unavailable",
        savedCredentialProfiles,
        hasSavedCredentials: Boolean(vault?.hasCredentials),
        prepareEnableProfileCredentials,
        useSavedCredential,
        forgetProfileCredential,
      }}
    >
      {children}
    </WorkspaceContext>
  );
}

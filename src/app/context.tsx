import { createContext, useContext } from "react";
import type { InstanceSession } from "@/api/session";
import type { Snapshot } from "@/api/state";
import type { InstanceOverviewResult } from "@/features/instances/foreground-overview";
import type { Profile, ProfileDetails } from "@/features/instances/profiles";
import type { Translate } from "@/lib/i18n";
import type { Version } from "@/proto/daemon/started_service_pb";
import type { DisplayPreferences } from "./display-preferences";
import type { DefaultWorkspacePage } from "./default-workspace-page";

export interface Workspace extends DisplayPreferences {
  profile: Profile;
  profiles: Profile[];
  defaultInstanceId: string;
  session: InstanceSession;
  snapshot: Snapshot;
  setTheme: (theme: DisplayPreferences["theme"]) => void;
  setLanguage: (language: DisplayPreferences["language"]) => void;
  setOverviewLayout: (layout: DisplayPreferences["overviewLayout"]) => boolean;
  refreshOverviewLayout: () => void;
  applyDisplayPreferences: (preferences: DisplayPreferences) => boolean;
  defaultWorkspacePage: DefaultWorkspacePage;
  setDefaultWorkspacePage: (page: DefaultWorkspacePage) => void;
  t: Translate;
  selectProfile: (id: string) => void;
  saveInstance: (details: ProfileDetails, expected?: Profile) => Promise<string>;
  removeInstance: (expected: Profile) => Promise<void>;
  setInstanceFavorite: (id: string, favorite: boolean) => Promise<void>;
  moveInstance: (id: string, direction: -1 | 1) => Promise<void>;
  setDefaultInstance: (id: string) => Promise<void>;
  saveProfile: (binding: Profile, endpoint: string, token: string, remember: boolean) => void;
  probeProfile: (binding: Profile, endpoint: string, token: string, signal: AbortSignal) => Promise<Version | undefined>;
  captureInstanceOverviewAuthority: () => AbortSignal;
  sampleSavedInstance: (binding: Profile, signal: AbortSignal, inForegroundVisit: () => boolean) => Promise<InstanceOverviewResult>;
  connectionFormRevision: number;
  connect: () => void;
  disconnect: () => void;
  forgetSavedConnection: () => void;
  forgetAllSavedCredentials: () => void;
  credentialMode: "legacy" | "per-profile" | "unavailable";
  savedCredentialProfiles: readonly string[];
  hasSavedCredentials: boolean;
  prepareEnableProfileCredentials: () => () => Promise<void>;
  useSavedCredential: (binding: Profile) => void;
  forgetProfileCredential: (binding: Profile) => Promise<void>;
  token: string;
  restoring: boolean;
  disconnecting: boolean;
  restoredConnection: boolean;
  remembering: boolean;
  storageError?: string;
}
export const WorkspaceContext = createContext<Workspace | null>(null);
export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error("Workspace provider is required");
  return workspace;
}

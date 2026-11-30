import { validateEndpoint } from "@/api/client";

export const PROFILE_LIMIT = 20;
const profileStorageKey = "singdeck.profiles.v1";
export const perProfileStorageKey = "singdeck.profiles.v2";
const labelLimit = 80;
const tagLimit = 16;
const reservedIds = new Set(["demo", "__proto__", "constructor", "prototype"]);
const endpointRevisionPattern = /^[a-f0-9]{32}$/u;

export type Theme = "light" | "dark" | "system";
export type ProfileStorageMode = "legacy" | "per-profile";
export interface Profile {
  id: string;
  name: string;
  endpoint: string;
  endpointRevision?: string;
  mode: "native" | "mock";
  tls: boolean;
  group?: string;
  tags?: string[];
  favorite?: boolean;
  lastConnected?: number;
  coreVersion?: string;
  apiVersion?: number;
  preferences: {
    autoReconnect: boolean;
    intervalMs: number;
    windowSeconds: number;
  };
}
export type ProfileDetails = Pick<Profile, "name" | "endpoint" | "group" | "tags">;
type ProfileBinding = Pick<Profile, "id" | "endpoint" | "endpointRevision">;

export function inferDefaultEndpoint(
  page?: Pick<Location, "origin" | "pathname">,
) {
  if (page?.pathname.startsWith("/dashboard/")) {
    try {
      return validateEndpoint(page.origin);
    } catch {
      // Keep the entry form usable when its hosting origin is not a valid API endpoint.
    }
  }
  return "http://127.0.0.1:9090";
}

const initialEndpoint = inferDefaultEndpoint(
  typeof location === "undefined" ? undefined : location,
);

export const defaultProfile: Profile = {
  id: "local",
  name: "sing-box instance",
  endpoint: initialEndpoint,
  mode: "native",
  tls: initialEndpoint.startsWith("https:"),
  preferences: { autoReconnect: true, intervalMs: 1000, windowSeconds: 60 },
};
export const mockProfile: Profile = {
  ...defaultProfile,
  id: "demo",
  name: "Demo workspace",
  mode: "mock",
  endpoint: "",
  tls: false,
};

function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const label = value.normalize("NFC").replace(/\p{Cc}/gu, " ").replace(/\p{Bidi_Control}/gu, "").trim();
  return label.slice(0, labelLimit).replace(/[\ud800-\udbff]$/u, "").trimEnd() || undefined;
}

function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const tags = new Map<string, string>();
  for (const item of value) {
    const tag = normalizeLabel(item);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!tags.has(key)) tags.set(key, tag);
    if (tags.size === tagLimit) break;
  }
  return tags.size ? [...tags.values()] : undefined;
}

export function sameProfileBinding(left: ProfileBinding | undefined, right: ProfileBinding | undefined): boolean {
  return !!left && !!right && left.id === right.id && left.endpoint === right.endpoint &&
    left.endpointRevision === right.endpointRevision;
}

function newEndpointRevision() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function ensureProfileEndpointRevision(profile: Profile): Profile {
  return profile.endpointRevision ? profile : { ...profile, endpointRevision: newEndpointRevision() };
}

export function withProfileEndpoint(profile: Profile, value: string): Profile {
  const endpoint = validateEndpoint(value);
  if (endpoint === profile.endpoint) return profile;
  return {
    ...profile,
    endpoint,
    endpointRevision: newEndpointRevision(),
    tls: endpoint.startsWith("https:"),
    lastConnected: undefined,
    coreVersion: undefined,
    apiVersion: undefined,
  };
}

export function updateProfileDetails(profile: Profile, details: ProfileDetails): Profile {
  const name = normalizeLabel(details.name);
  if (!name) throw new Error("Enter an instance name.");
  return {
    ...withProfileEndpoint(profile, details.endpoint),
    name,
    group: normalizeLabel(details.group),
    tags: normalizeTags(details.tags),
  };
}

function normalizeProfiles(records: readonly unknown[], ignoreInvalidBindings: boolean): Profile[] {
  const profiles: Profile[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (profiles.length === PROFILE_LIMIT) break;
    if (!record || typeof record !== "object") continue;
    const p = record as Record<string, unknown>;
    if (
      p.mode !== "native" ||
      typeof p.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(p.id) ||
      reservedIds.has(p.id) ||
      seen.has(p.id) ||
      typeof p.name !== "string" ||
      typeof p.endpoint !== "string"
    ) continue;

    let endpoint: string;
    let endpointRevision: string | undefined;
    try {
      endpoint = validateEndpoint(p.endpoint);
      if (p.endpointRevision !== undefined) {
        if (typeof p.endpointRevision !== "string" || !endpointRevisionPattern.test(p.endpointRevision))
          throw new Error("Invalid endpoint revision.");
        endpointRevision = p.endpointRevision;
      }
    } catch (error) {
      if (ignoreInvalidBindings) continue;
      throw error;
    }
    seen.add(p.id);
    const prefs = p.preferences && typeof p.preferences === "object"
      ? p.preferences as Record<string, unknown>
      : {};
    // Allowlist every persisted field, including each preference.
    profiles.push({
      id: p.id,
      name: normalizeLabel(p.name) ?? defaultProfile.name,
      endpoint,
      ...(endpointRevision && { endpointRevision }),
      mode: "native",
      tls: endpoint.startsWith("https:"),
      group: normalizeLabel(p.group),
      tags: normalizeTags(p.tags),
      favorite: typeof p.favorite === "boolean" ? p.favorite : undefined,
      lastConnected:
        typeof p.lastConnected === "number" && p.lastConnected >= 0 && p.lastConnected <= 8_640_000_000_000_000
          ? p.lastConnected
          : undefined,
      coreVersion: normalizeLabel(p.coreVersion),
      apiVersion:
        typeof p.apiVersion === "number" && Number.isSafeInteger(p.apiVersion) && p.apiVersion >= 0
          ? p.apiVersion
          : undefined,
      preferences: {
        autoReconnect: prefs.autoReconnect !== false,
        intervalMs:
          typeof prefs.intervalMs === "number" && [1000, 2000, 5000].includes(prefs.intervalMs)
            ? prefs.intervalMs
            : defaultProfile.preferences.intervalMs,
        windowSeconds:
          typeof prefs.windowSeconds === "number" && [60, 180, 300].includes(prefs.windowSeconds)
            ? prefs.windowSeconds
            : defaultProfile.preferences.windowSeconds,
      },
    });
  }
  return profiles;
}

export function loadProfiles(mode?: ProfileStorageMode): Profile[] {
  const profiles = loadStoredProfiles(mode);
  return profiles.length ? profiles : [defaultProfile];
}

export function loadStoredProfiles(mode?: ProfileStorageMode): Profile[] {
  try {
    return readStoredProfiles(mode);
  } catch {
    return [];
  }
}

export function readStoredProfiles(mode: ProfileStorageMode = "legacy"): Profile[] {
  const key = mode === "per-profile" ? perProfileStorageKey : profileStorageKey;
  const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
  // Keep the legacy read window so overwritten or out-of-window records cannot restore credentials.
  return Array.isArray(saved) ? normalizeProfiles(saved.slice(0, PROFILE_LIMIT), true) : [];
}

export function hasPerProfileRoster() {
  return localStorage.getItem(perProfileStorageKey) !== null;
}

export function saveProfiles(profiles: readonly Profile[], mode: ProfileStorageMode = "legacy") {
  const key = mode === "per-profile" ? perProfileStorageKey : profileStorageKey;
  localStorage.setItem(key, JSON.stringify(normalizeProfiles(profiles, false)));
}

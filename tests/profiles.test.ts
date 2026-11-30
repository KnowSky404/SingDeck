import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultProfile,
  loadProfiles,
  loadStoredProfiles,
  mockProfile,
  PROFILE_LIMIT,
  sameProfileBinding,
  saveProfiles,
  updateProfileDetails,
  withProfileEndpoint,
} from "@/features/instances/profiles";
import {
  claimRememberedConnection,
  revokeCurrentRememberedConnection,
} from "@/features/instances/remembered-connection";

const storageKey = "singdeck.profiles.v1";
const rememberedKey = "singdeck.remembered-connection";
let storage: Map<string, string>;

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("instance profile metadata", () => {
  it("reads legacy profiles and resolves duplicates in the original storage order", () => {
    storage.set(storageKey, JSON.stringify([
      {
        id: "office",
        name: " Office ",
        endpoint: "https://office.example.org///",
        mode: "native",
        tls: false,
        lastConnected: 1234,
        apiVersion: 4,
        preferences: { autoReconnect: false, intervalMs: 2000, windowSeconds: 180 },
      },
      { ...defaultProfile, id: "office", endpoint: "https://different.example.org" },
      { ...defaultProfile, id: "unsafe", endpoint: "http://remote.example.org" },
      mockProfile,
    ]));

    expect(loadStoredProfiles()).toMatchObject([{
      id: "office",
      name: "Office",
      endpoint: "https://office.example.org",
      mode: "native",
      tls: true,
      lastConnected: 1234,
      apiVersion: 4,
      preferences: { autoReconnect: false, intervalMs: 2000, windowSeconds: 180 },
    }]);
  });

  it("writes an allowlisted roster without extra credentials in profiles or preferences", () => {
    const profile = {
      ...defaultProfile,
      id: "main-vps",
      name: " Main VPS ",
      endpoint: "https://api.example.org/",
      group: " Work ",
      tags: [" Worker ", "worker", "\u202eEast", ""],
      favorite: true,
      coreVersion: " 1.14.0 ",
      apiVersion: 4,
      token: "top-level-fixture",
      preferences: { ...defaultProfile.preferences, autoReconnect: false, token: "nested-fixture" },
    };
    saveProfiles([mockProfile, profile, { ...profile, name: "Duplicate" }]);

    expect(JSON.parse(storage.get(storageKey)!)).toEqual([{
      id: "main-vps",
      name: "Main VPS",
      endpoint: "https://api.example.org",
      mode: "native",
      tls: true,
      group: "Work",
      tags: ["Worker", "East"],
      favorite: true,
      coreVersion: "1.14.0",
      apiVersion: 4,
      preferences: { autoReconnect: false, intervalMs: 1000, windowSeconds: 60 },
    }]);
  });

  it("retains the legacy read boundary and caps new writes at 20 native profiles", () => {
    const roster = Array.from({ length: PROFILE_LIMIT + 1 }, (_, index) => ({
      ...defaultProfile,
      id: `instance-${index}`,
    }));
    storage.set(storageKey, JSON.stringify([mockProfile, ...roster]));
    expect(loadStoredProfiles()).toHaveLength(PROFILE_LIMIT - 1);
    expect(loadStoredProfiles().some(({ id }) => id === `instance-${PROFILE_LIMIT - 1}`)).toBe(false);

    saveProfiles([mockProfile, ...roster]);
    expect(loadStoredProfiles()).toHaveLength(PROFILE_LIMIT);
    expect(loadStoredProfiles().at(-1)?.id).toBe(`instance-${PROFILE_LIMIT - 1}`);
  });

  it("uses the default only as an entry fallback", () => {
    storage.set(storageKey, "invalid JSON");
    expect(loadStoredProfiles()).toEqual([]);
    expect(loadProfiles()).toEqual([defaultProfile]);
  });

  it("keeps connection observations on metadata edits and clears them on an endpoint change", () => {
    const connected = {
      ...defaultProfile,
      endpoint: "https://api.example.org",
      tls: true,
      lastConnected: 1234,
      coreVersion: "1.14.0",
      apiVersion: 4,
      favorite: true,
      group: "Previous",
      tags: ["Previous"],
    };
    const renamed = updateProfileDetails(connected, {
      name: "  Office ",
      endpoint: "https://api.example.org///",
      group: " Ops ",
      tags: [" On-call ", "on-call"],
    });
    expect(renamed).toMatchObject({
      name: "Office", group: "Ops", tags: ["On-call"], favorite: true,
      endpoint: connected.endpoint, lastConnected: 1234, coreVersion: "1.14.0", apiVersion: 4,
    });

    const moved = updateProfileDetails(renamed, {
      name: "Office",
      endpoint: "http://127.0.0.1:9090/",
      group: " ",
    });
    expect(moved).toMatchObject({ endpoint: "http://127.0.0.1:9090", tls: false, favorite: true });
    for (const field of ["lastConnected", "coreVersion", "apiVersion", "group", "tags"] as const)
      expect(moved[field]).toBeUndefined();
    expect(connected.coreVersion).toBe("1.14.0");
  });

  it("persists an endpoint revision and changes it even when the former address is restored", () => {
    const initial = { ...defaultProfile, endpoint: "https://api.example.org", tls: true };
    const moved = withProfileEndpoint(initial, "https://alternate.example.org/");
    const returned = withProfileEndpoint(moved, initial.endpoint);
    expect(returned.endpoint).toBe(initial.endpoint);
    expect(moved.endpointRevision).toMatch(/^[a-f0-9]{32}$/);
    expect(sameProfileBinding(returned, initial)).toBe(false);
    const renamed = { ...returned, name: "Renamed" };
    expect(sameProfileBinding(returned, renamed)).toBe(true);
    expect(withProfileEndpoint(returned, `${returned.endpoint}/`)).toBe(returned);
    saveProfiles([returned]);
    expect(sameProfileBinding(loadStoredProfiles()[0], returned)).toBe(true);

    storage.set(storageKey, JSON.stringify([{ ...returned, endpointRevision: "invalid" }]));
    expect(loadStoredProfiles()).toEqual([]);
  });

  it("rejects a blank normalized name or an endpoint with embedded credentials", () => {
    expect(() => updateProfileDetails(defaultProfile, {
      name: "\u202e ",
      endpoint: defaultProfile.endpoint,
    })).toThrow("Enter an instance name.");
    expect(() => updateProfileDetails(defaultProfile, {
      name: "Office",
      endpoint: "https://api.example.org/?token=fixture",
    })).toThrow("Use an HTTP(S) endpoint without credentials");
  });
});

describe("remembered selection lock", () => {
  function holdLock() {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("navigator", {
      locks: { request: async (_name: string, _options: LockOptions, action: () => unknown) => {
        await held;
        return action();
      } },
    });
    vi.stubGlobal("indexedDB", {});
    return release;
  }

  it("forgets the selection current when the lock opens", async () => {
    const release = holdLock();
    storage.set(rememberedKey, "+first-selection");
    const forgetting = revokeCurrentRememberedConnection();
    storage.set(rememberedKey, "+later-selection");
    release();
    await expect(forgetting).resolves.toBe("later-selection");
    expect(storage.get(rememberedKey)).toBe("-later-selection");
  });

  it("preserves a different selection when a delayed claim has stale binding authority", async () => {
    const release = holdLock();
    const profile = { ...defaultProfile, endpoint: "https://api.example.org", tls: true };
    saveProfiles([profile]);
    storage.set(rememberedKey, "+current-selection");
    const claim = claimRememberedConnection("pending-selection", undefined, profile);
    const moved = withProfileEndpoint(profile, "https://alternate.example.org");
    saveProfiles([withProfileEndpoint(moved, profile.endpoint)]);
    release();
    await expect(claim).rejects.toThrow("Remembered endpoint changed before reservation.");
    expect(storage.get(rememberedKey)).toBe("+current-selection");
  });
});

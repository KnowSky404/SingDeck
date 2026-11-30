import {
  defaultProfile,
  ensureProfileEndpointRevision,
  PROFILE_LIMIT,
  readStoredProfiles,
  sameProfileBinding,
  saveProfiles,
  type Profile,
  type ProfileStorageMode,
} from "./profiles";
import {
  canRememberConnection,
  finishQueuedConnectionRevocationUnderLock,
  markConnectionRevoked,
  revokeRememberedConnectionUnderLock,
  withProfileStorageLock,
} from "./remembered-connection";

export interface VaultReference {
  id: string;
  profileId: string;
  endpoint: string;
  endpointRevision: string;
}

export interface VaultState {
  records: readonly VaultReference[];
  selected?: VaultReference;
  hasCredentials: boolean;
  roster: Profile[];
}

interface EncryptedCredential {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

type VaultRecord = VaultReference & EncryptedCredential & { migrated?: true };
type VaultReservation = VaultReference & { expiresAt: number };
type LegacyRecord = Omit<VaultReference, "endpointRevision"> & EncryptedCredential;
interface VaultContents {
  records: VaultRecord[];
  reservations: VaultReservation[];
  selectedId?: string;
}

const databaseName = "singdeck.remembered-connection";
const legacyStore = "connections";
const legacySlot = "active";
const vaultStore = "profile-credentials";
const contentsKey = "contents";
const vaultVersion = 2;
const reservationLifetime = 5 * 60 * 1000;
const revocationPrefix = "singdeck.profile-credentials.revoked.";
export const credentialVaultChangeKey = "singdeck.profile-credentials.changed";

export function isCredentialVaultStorageChange(key: string | null) {
  return key === null || key === credentialVaultChangeKey || key.startsWith(revocationPrefix) ||
    key === databaseName || key.startsWith(`${databaseName}.revoked.`);
}

function storageFailure() {
  return new Error("Could not access saved connections. Check your browser storage settings.");
}

function staleMigration() {
  return new Error("The saved connection changed. Review it before enabling per-instance storage.");
}

function withVaultLock<T>(action: (scope: AbortSignal) => Promise<T>, signal?: AbortSignal) {
  if (!canRememberConnection()) return Promise.reject(storageFailure());
  return withProfileStorageLock(action, signal);
}

function openDatabase(signal: AbortSignal, upgrade?: (
  database: IDBDatabase, transaction: IDBTransaction, fail: (error: unknown) => void,
) => void) {
  signal.throwIfAborted();
  return new Promise<IDBDatabase | undefined>((resolve, reject) => {
    const request = upgrade ? indexedDB.open(databaseName, vaultVersion) : indexedDB.open(databaseName);
    let startedUpgrade = false;
    let canceled = false;
    let absent = false;
    let upgradeError: unknown;
    const fail = (error: unknown) => {
      upgradeError = error;
      request.transaction?.abort();
    };
    const abort = () => {
      canceled = true;
      if (upgrade && startedUpgrade) {
        try {
          request.transaction?.abort();
        } catch {
          // Let the open event report a transaction that already committed.
        }
      } else reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    // A transient legacy handle can finish closing within the caller's deadline.
    // If the deadline expires before the upgrade starts, abort any late upgrade below.
    request.onupgradeneeded = (event) => {
      startedUpgrade = true;
      const transaction = request.transaction!;
      if (canceled || signal.aborted) {
        transaction.abort();
        return;
      }
      if (!upgrade) {
        absent = event.oldVersion === 0;
        transaction.abort();
        return;
      }
      try {
        upgrade(request.result, transaction, fail);
      } catch (error) {
        fail(error);
      }
    };
    request.onerror = () => {
      signal.removeEventListener("abort", abort);
      if (absent && !signal.aborted) resolve(undefined);
      else reject(upgradeError ?? (signal.aborted ? signal.reason : storageFailure()));
    };
    request.onsuccess = () => {
      signal.removeEventListener("abort", abort);
      const database = request.result;
      database.onversionchange = () => database.close();
      if (canceled && !(upgrade && startedUpgrade)) database.close();
      else resolve(database);
    };
  });
}

function readLegacy(database: IDBDatabase, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<LegacyRecord | undefined>((resolve, reject) => {
    const transaction = database.transaction(legacyStore);
    const request = transaction.objectStore(legacyStore).get(legacySlot);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    // Completing the request does not release the legacy transaction before the upgrade.
    transaction.oncomplete = () => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(signal.reason);
      else resolve(request.result as LegacyRecord | undefined);
    };
    transaction.onabort = () => {
      signal.removeEventListener("abort", stop);
      reject(signal.aborted ? signal.reason : storageFailure());
    };
  });
}

function transact<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  signal: AbortSignal,
  action: (contents: VaultContents) => T,
) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(vaultStore, mode);
    const store = transaction.objectStore(vaultStore);
    const request = store.get(contentsKey);
    let result: T;
    let failure: unknown;
    const stop = () => {
      try {
        transaction.abort();
      } catch {
        // Use the transaction outcome when a commit can no longer be canceled.
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    request.onsuccess = () => {
      try {
        signal.throwIfAborted();
        const contents = request.result as VaultContents | undefined;
        if (!contents || !Array.isArray(contents.records) || !Array.isArray(contents.reservations)
          || contents.records.length > PROFILE_LIMIT || contents.reservations.length > PROFILE_LIMIT)
          throw storageFailure();
        result = action(contents);
        if (mode === "readwrite") store.put(contents, contentsKey);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => {
      signal.removeEventListener("abort", stop);
      resolve(result);
    };
    transaction.onabort = () => {
      signal.removeEventListener("abort", stop);
      reject(failure ?? (signal.aborted ? signal.reason : storageFailure()));
    };
  });
}

function referenceFor(id: string, profile: Profile): VaultReference {
  if (!profile.endpointRevision) throw new Error("The instance endpoint needs to be verified again.");
  return { id, profileId: profile.id, endpoint: profile.endpoint, endpointRevision: profile.endpointRevision };
}

function reference(record: VaultReference): VaultReference {
  const { id, profileId, endpoint, endpointRevision } = record;
  return { id, profileId, endpoint, endpointRevision };
}

function currentProfile(binding: VaultReference, profiles = readStoredProfiles("per-profile")) {
  const profile = profiles.find(({ id }) => id === binding.profileId);
  return sameProfileBinding(profile, { ...binding, id: binding.profileId }) ? profile : undefined;
}

function sameReference(left: VaultReference, right: VaultReference) {
  return left.id === right.id && left.profileId === right.profileId && left.endpoint === right.endpoint &&
    left.endpointRevision === right.endpointRevision;
}

function revocationKey(id: string) {
  return revocationPrefix + id;
}

function isAvailable(id: string) {
  return localStorage.getItem(revocationKey(id)) === "0";
}

function legacyRevocationKey(id: string) {
  return `${databaseName}.revoked.${id}`;
}

function isRecordAvailable(record: VaultRecord) {
  return isAvailable(record.id) && (!record.migrated || (
    localStorage.getItem(databaseName) !== `-${record.id}` &&
    localStorage.getItem(legacyRevocationKey(record.id)) !== "1"
  ));
}

export function markVaultCredentialRevoked(id: string) {
  try {
    if (isAvailable(id)) {
      localStorage.setItem(revocationKey(id), "1");
      notifyChange();
    }
    return true;
  } catch {
    return false;
  }
}

export function markOwnedLegacyCredentialRevoked(id: string) {
  // A peer can move the owned ID between stores before its tab observes the cutover.
  const legacyMarked = markConnectionRevoked(id);
  const migratedMarked = markVaultCredentialRevoked(id);
  return legacyMarked && migratedMarked;
}

function removeMarker(id: string) {
  try {
    localStorage.removeItem(revocationKey(id));
  } catch {
    // The database has already removed the record or reservation.
  }
}

function notifyChange() {
  try {
    localStorage.setItem(credentialVaultChangeKey, crypto.randomUUID());
  } catch {
    // The durable transaction remains authoritative.
  }
  globalThis.dispatchEvent?.(new Event(credentialVaultChangeKey));
}

function publicState(contents: VaultContents): VaultState {
  const profiles = readStoredProfiles("per-profile");
  const records = contents.records
    .filter((record) => isRecordAvailable(record) && currentProfile(record, profiles))
    .map(reference);
  return {
    records,
    selected: records.find(({ id }) => id === contents.selectedId),
    hasCredentials: contents.records.length > 0 || contents.reservations.length > 0,
    roster: profiles.length ? profiles : [defaultProfile],
  };
}

function isVault(database: IDBDatabase) {
  if (database.version === 1 && database.objectStoreNames.contains(legacyStore)) return false;
  if (database.version === vaultVersion && database.objectStoreNames.contains(vaultStore)) return true;
  throw storageFailure();
}

export async function readCredentialStorageMode(signal: AbortSignal): Promise<ProfileStorageMode> {
  if (!globalThis.indexedDB) throw storageFailure();
  const database = await openDatabase(signal);
  if (!database) return "legacy";
  try {
    return isVault(database) ? "per-profile" : "legacy";
  } finally {
    database.close();
  }
}

export function readCredentialStorageModeHint(signal?: AbortSignal): Promise<ProfileStorageMode> {
  // A mode hint only inspects the schema. Actions recheck authority under the shared lock.
  const deadline = AbortSignal.timeout(3000);
  return readCredentialStorageMode(signal ? AbortSignal.any([signal, deadline]) : deadline);
}

export async function readCredentialVaultUnderLock(signal: AbortSignal): Promise<VaultState | undefined> {
  const database = await openDatabase(signal);
  if (!database) return;
  try {
    if (isVault(database))
      return await transact(database, "readonly", signal, publicState);
  } finally {
    database.close();
  }
}

export function readCredentialVault(signal?: AbortSignal): Promise<VaultState | undefined> {
  return withVaultLock(readCredentialVaultUnderLock, signal);
}

export function readCredentialVaultAfterLock(signal: AbortSignal): Promise<VaultState | undefined> {
  if (!canRememberConnection()) return Promise.reject(storageFailure());
  return navigator.locks.request(databaseName, { signal }, () =>
    readCredentialVaultUnderLock(AbortSignal.any([signal, AbortSignal.timeout(3000)])),
  );
}

function legacySelection() {
  const marker = localStorage.getItem(databaseName);
  if (!marker || !/^[+?~]/u.test(marker)) return;
  const id = marker.slice(1);
  if (id && localStorage.getItem(legacyRevocationKey(id)) !== "1") return id;
}

function vaultData(binding: VaultReference) {
  return new TextEncoder().encode(JSON.stringify([binding.id, binding.profileId, binding.endpoint, binding.endpointRevision]));
}

async function encrypt(binding: VaultReference, cleartext: Uint8Array<ArrayBuffer>): Promise<VaultRecord> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: vaultData(binding) }, key, cleartext,
  );
  return { ...binding, key, iv, ciphertext };
}

async function migrateRecord(legacy: LegacyRecord, profile: Profile): Promise<VaultRecord> {
  const additionalData = new TextEncoder().encode(JSON.stringify([legacy.id, legacy.profileId, legacy.endpoint]));
  const cleartext = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: legacy.iv, additionalData }, legacy.key, legacy.ciphertext,
  ));
  try {
    return { ...await encrypt(referenceFor(legacy.id, profile), cleartext), migrated: true };
  } finally {
    cleartext.fill(0);
  }
}

export function enableCredentialVault(expectedLegacyId: string | undefined, signal?: AbortSignal): Promise<VaultState> {
  return withVaultLock(async (scope) => {
    const existing = await openDatabase(scope);
    let legacy: LegacyRecord | undefined;
    if (existing) {
      try {
        if (isVault(existing))
          return await transact(existing, "readonly", scope, publicState);
        legacy = await readLegacy(existing, scope);
      } finally {
        existing.close();
      }
    }
    if (legacySelection() !== expectedLegacyId) throw staleMigration();
    let original: Profile | undefined;
    let migrated: VaultRecord | undefined;
    let reserveFlag = false;
    if (expectedLegacyId) {
      if (legacy?.id !== expectedLegacyId) throw staleMigration();
      const profile = readStoredProfiles("legacy").find(({ id }) => id === legacy!.profileId);
      if (!profile || legacy.endpoint !== profile.endpoint) throw staleMigration();
      original = profile;
      migrated = await migrateRecord(legacy, ensureProfileEndpointRevision(profile));
    }
    scope.throwIfAborted();
    const initial: VaultContents = { records: migrated ? [migrated] : [], reservations: [], selectedId: migrated?.id };
    try {
      const database = await openDatabase(scope, (opened, transaction, fail) => {
        const old = opened.objectStoreNames.contains(legacyStore)
          ? transaction.objectStore(legacyStore)
          : opened.createObjectStore(legacyStore);
        const store = opened.createObjectStore(vaultStore);
        const request = old.get(legacySlot);
        request.onsuccess = () => {
          try {
            scope.throwIfAborted();
            if (legacySelection() !== expectedLegacyId ||
              (migrated && (request.result?.id !== migrated.id || request.result.profileId !== migrated.profileId ||
                request.result.endpoint !== migrated.endpoint))) throw staleMigration();
            const profiles = readStoredProfiles("legacy");
            let next = profiles;
            if (migrated && original) {
              if (!sameProfileBinding(profiles.find(({ id }) => id === original!.id), original)) throw staleMigration();
              localStorage.setItem(revocationKey(migrated.id), "0");
              reserveFlag = true;
              if (migrated.endpointRevision !== original.endpointRevision)
                next = profiles.map((profile) => profile.id === migrated!.profileId
                  ? { ...profile, endpointRevision: migrated!.endpointRevision }
                  : profile);
            }
            // This copy is authoritative only if the IndexedDB upgrade commits.
            saveProfiles(next, "per-profile");
            store.put(initial, contentsKey);
            old.delete(legacySlot);
          } catch (error) {
            fail(error);
          }
        };
      });
      if (!database) throw storageFailure();
      database.close();
    } catch (error) {
      if (migrated && reserveFlag) removeMarker(migrated.id);
      throw error;
    }
    if (migrated) {
      // An old tab can record a denial while the upgrade transaction commits.
      if (!isRecordAvailable(migrated)) {
        await forgetVaultProfileUnderLock(migrated.profileId, AbortSignal.timeout(3000), migrated.id);
        return publicState({ records: [], reservations: [] });
      }
      try {
        const marker = localStorage.getItem(databaseName);
        if (marker?.slice(1) === migrated.id) localStorage.removeItem(databaseName);
      } catch {
        // Existing applications cannot open a version-2 database.
      }
    }
    notifyChange();
    return publicState(initial);
  }, signal);
}

async function accessVault<T>(
  mode: IDBTransactionMode,
  scope: AbortSignal,
  action: (contents: VaultContents) => T,
) {
  if (mode === "readwrite" && !canRememberConnection()) throw storageFailure();
  const database = await openDatabase(scope);
  if (!database) throw storageFailure();
  try {
    if (!isVault(database)) throw storageFailure();
    if (mode === "readonly") return await transact(database, mode, scope, action);
    const { result, removed } = await transact(database, mode, scope, (contents) => {
      const ids = [...contents.records, ...contents.reservations].map(({ id }) => id);
      const now = Date.now();
      contents.reservations = contents.reservations.filter(({ expiresAt }) => expiresAt > now);
      const result = action(contents);
      const remaining = new Set([...contents.records, ...contents.reservations].map(({ id }) => id));
      return { result, removed: ids.filter((id) => !remaining.has(id)) };
    });
    for (const id of removed) removeMarker(id);
    notifyChange();
    return result;
  } finally {
    database.close();
  }
}

export function revokeOwnedLegacyCredential(profile: Profile, id: string, queued = false): Promise<ProfileStorageMode> {
  if (!canRememberConnection()) return Promise.reject(storageFailure());
  const revoke = async (signal: AbortSignal) => {
    const mode = await readCredentialStorageMode(signal);
    signal.throwIfAborted();
    if (mode === "legacy") {
      if (queued) await finishQueuedConnectionRevocationUnderLock(id, signal);
      else revokeRememberedConnectionUnderLock(id);
    } else {
      await accessVault("readwrite", signal, (contents) => {
        const migrated = contents.records.find((record) => record.migrated && record.id === id &&
          record.profileId === profile.id && record.endpoint === profile.endpoint &&
          (profile.endpointRevision === undefined || record.endpointRevision === profile.endpointRevision));
        if (!migrated) return;
        contents.records = contents.records.filter((record) => record !== migrated);
        if (contents.selectedId === id) contents.selectedId = undefined;
      });
    }
    return mode;
  };
  return queued
    ? navigator.locks.request(databaseName, () => revoke(AbortSignal.timeout(3000)))
    : withVaultLock(revoke);
}

export async function reserveVaultCredentialUnderLock(id: string, profile: Profile, signal: AbortSignal) {
  const binding = referenceFor(id, profile);
  let reserveFlag = false;
  try {
    return await accessVault("readwrite", signal, (contents) => {
      const profiles = readStoredProfiles("per-profile");
      if (!currentProfile(binding, profiles) || localStorage.getItem(revocationKey(id)) !== null ||
        contents.records.some((record) => record.id === id) || contents.reservations.some((record) => record.id === id))
        return false;
      contents.records = contents.records.filter((record) => currentProfile(record, profiles));
      contents.reservations = contents.reservations.filter((record) => currentProfile(record, profiles));
      if (!contents.records.some(({ id }) => id === contents.selectedId)) contents.selectedId = undefined;
      localStorage.setItem(revocationKey(id), "0");
      reserveFlag = true;
      contents.reservations = contents.reservations.filter(({ profileId }) => profileId !== profile.id);
      contents.reservations.push({ ...binding, expiresAt: Date.now() + reservationLifetime });
      return true;
    });
  } catch (error) {
    if (reserveFlag) removeMarker(id);
    throw error;
  }
}

export async function rememberVaultCredential(id: string, profile: Profile, token: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const binding = referenceFor(id, profile);
  const cleartext = new TextEncoder().encode(token);
  let record: VaultRecord;
  try {
    record = await encrypt(binding, cleartext);
  } finally {
    cleartext.fill(0);
  }
  return withVaultLock((scope) => accessVault("readwrite", scope, (contents) => {
    const reserved = contents.reservations.find((item) => sameReference(item, binding));
    if (!reserved) return false;
    contents.reservations = contents.reservations.filter((item) => item !== reserved);
    if (!currentProfile(binding) || !isAvailable(id)) return false;
    contents.records = contents.records.filter(({ profileId }) => profileId !== profile.id);
    contents.records.push(record);
    contents.selectedId = id;
    return true;
  }), signal);
}

export function restoreVaultCredential(binding: VaultReference, signal: AbortSignal) {
  return withVaultLock(async (scope) => {
    const record = await accessVault("readonly", scope, (contents) =>
      contents.records.find((record) => sameReference(record, binding)));
    if (!record || !isRecordAvailable(record) || !currentProfile(record)) return;
    const cleartext = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: record.iv, additionalData: vaultData(record) },
      record.key,
      record.ciphertext,
    ));
    try {
      scope.throwIfAborted();
      const profile = currentProfile(record);
      if (profile && isRecordAvailable(record))
        return { id: record.id, profile, token: new TextDecoder().decode(cleartext) };
    } finally {
      cleartext.fill(0);
    }
  }, signal);
}

export function startVaultCredential(id: string, profile: Profile, start: () => void, signal: AbortSignal, requireStartupSelection = false) {
  return withVaultLock(async (scope) => {
    const binding = referenceFor(id, profile);
    const record = await accessVault("readonly", scope, (contents) => {
      if (requireStartupSelection && contents.selectedId !== id) return;
      return contents.records.find((entry) => sameReference(entry, binding));
    });
    scope.throwIfAborted();
    if (!record || !isRecordAvailable(record) || !currentProfile(binding)) return false;
    start();
    return true;
  }, signal);
}

export function forgetVaultProfileUnderLock(profileId: string, signal: AbortSignal, expectedId?: string) {
  return accessVault("readwrite", signal, (contents) => {
    const matches = (binding: VaultReference) =>
      binding.profileId === profileId && (expectedId === undefined || binding.id === expectedId);
    if (contents.records.some((record) => matches(record) && record.id === contents.selectedId))
      contents.selectedId = undefined;
    contents.records = contents.records.filter((record) => !matches(record));
    contents.reservations = contents.reservations.filter((record) => !matches(record));
  });
}

export function forgetVaultCredential(profileId: string, id?: string, signal?: AbortSignal) {
  return withVaultLock((scope) => forgetVaultProfileUnderLock(profileId, scope, id), signal);
}

export function queueVaultCredentialRevocation(profileId: string, id: string) {
  return navigator.locks.request(databaseName, async () => {
    await forgetVaultProfileUnderLock(profileId, AbortSignal.timeout(3000), id);
  });
}

function forgetAllVaultCredentialsUnderLock(signal: AbortSignal) {
  return accessVault("readwrite", signal, (contents) => {
    contents.records = [];
    contents.reservations = [];
    contents.selectedId = undefined;
  });
}

export async function forgetAllVaultCredentialsIfEnabledUnderLock(signal: AbortSignal): Promise<boolean> {
  const database = await openDatabase(signal);
  if (!database) return false;
  try {
    if (!isVault(database)) return false;
  } finally {
    database.close();
  }
  await forgetAllVaultCredentialsUnderLock(signal);
  return true;
}

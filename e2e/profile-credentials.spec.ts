import { access } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  ConnectionEventsSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedAtSchema,
  StatusSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

const rpcPrefix = "/daemon.StartedService/";
const fixturePrefix = "/credential-fixture/";
const databaseName = "singdeck.remembered-connection";
const legacyPath = "/legacy/";
const legacyDist = process.env.SINGDECK_LEGACY_DIST;
const enableTitle = "Enable per-instance credentials";
const forgetAllTitle = "Forget all saved credentials";

type Instance = "alpha" | "beta";
const credentials: Record<Instance, string> = {
  alpha: "fixture-alpha-only",
  beta: "fixture-beta-only",
};
const rollbackCredential = "fixture-old-app-manual-only";

type FixtureRequest = { instance: string; method: string; matched: boolean; rejected: boolean };

test.use({ trace: "off" });
test.describe.configure({ timeout: 60_000 });
test.beforeEach(async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  await installFixture(page);
});

function frame(data: Uint8Array = new Uint8Array(), flag = 0) {
  const payload = new Uint8Array(data.length + 5);
  const header = new DataView(payload.buffer);
  header.setUint8(0, flag);
  header.setUint32(1, data.length);
  payload.set(data, 5);
  return Array.from(payload);
}

async function installFixture(page: Page) {
  const frames = {
    GetVersion: frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 }))),
    GetStartedAt: frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1n }))),
    SubscribeStatus: frame(toBinary(StatusSchema, create(StatusSchema, { memory: 1024n }))),
    SubscribeServiceStatus: frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED }))),
    SubscribeConnections: frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true }))),
  };
  const trailer = (status: number) => frame(new TextEncoder().encode(`grpc-status: ${status}\r\n`), 128);
  await page.addInitScript(({ rpc, prefix, expected, replacement, frames, empty, allowed, denied }) => {
    const observed: FixtureRequest[] = [];
    const canceledStatus: string[] = [];
    const rejectedInstances = new Set<string>();
    document.addEventListener("credential-fixture-requests", () => {
      document.dispatchEvent(new CustomEvent("credential-fixture-observed", { detail: [...observed] }));
    });
    document.addEventListener("credential-fixture-cancellations", () => {
      document.dispatchEvent(new CustomEvent("credential-fixture-canceled-status", { detail: [...canceledStatus] }));
    });
    document.addEventListener("credential-fixture-reject-version", (event) => {
      rejectedInstances.add((event as CustomEvent<string>).detail);
    });
    document.addEventListener("credential-fixture-allow-manual-rollback", () => { expected.alpha = replacement; });
    const fetchActual = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? input.toString(), location.href);
      if (!url.pathname.includes(rpc)) return fetchActual(input, init);
      if (url.origin !== location.origin || !url.pathname.startsWith(prefix))
        throw new TypeError("Unexpected RPC endpoint in credential fixture");
      const [instance, method] = url.pathname.slice(prefix.length).split(rpc);
      const expectedToken = expected[instance as Instance];
      const matched = Boolean(expectedToken) &&
        new Headers(init?.headers ?? request?.headers).get("authorization") === `Bearer ${expectedToken}`;
      const rejected = !matched || (method === "GetVersion" && rejectedInstances.has(instance));
      observed.push({ instance, method, matched, rejected });
      const signal = init?.signal ?? request?.signal;
      signal?.throwIfAborted();
      const headers = { "content-type": "application/grpc-web+proto" };
      const bytes = Uint8Array.from(frames[method as keyof typeof frames] ?? empty);
      let stop = () => {};
      let canceled = false;
      const recordCancellation = () => {
        if (method === "SubscribeStatus" && !canceled) canceledStatus.push(instance);
        canceled = true;
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (rejected) {
            controller.enqueue(Uint8Array.from(denied));
            controller.close();
            return;
          }
          controller.enqueue(bytes);
          if (!method.startsWith("Subscribe")) {
            controller.enqueue(Uint8Array.from(allowed));
            controller.close();
            return;
          }
          const timer = method === "SubscribeStatus" ? setInterval(() => controller.enqueue(bytes), 200) : undefined;
          const abort = () => {
            recordCancellation();
            stop();
            controller.error(signal?.reason);
          };
          const rejectStatus = () => {
            stop();
            controller.enqueue(Uint8Array.from(denied));
            controller.close();
          };
          stop = () => {
            clearInterval(timer);
            signal?.removeEventListener("abort", abort);
            document.removeEventListener("credential-fixture-reject-status", rejectStatus);
          };
          signal?.addEventListener("abort", abort, { once: true });
          if (method === "SubscribeStatus")
            document.addEventListener("credential-fixture-reject-status", rejectStatus, { once: true });
        },
        cancel() {
          recordCancellation();
          stop();
        },
      });
      return new Response(body, { headers });
    };
  }, {
    rpc: rpcPrefix,
    prefix: fixturePrefix,
    expected: credentials,
    replacement: rollbackCredential,
    frames,
    empty: frame(),
    allowed: trailer(0),
    denied: trailer(16),
  });
}

function fixtureRequests(page: Page) {
  return page.evaluate(() => {
    let observed: FixtureRequest[] = [];
    document.addEventListener("credential-fixture-observed", (event) => {
      observed = (event as CustomEvent<FixtureRequest[]>).detail;
    }, { once: true });
    document.dispatchEvent(new Event("credential-fixture-requests"));
    return observed;
  });
}

function canceledStatusSubscriptions(page: Page) {
  return page.evaluate(() => {
    let canceled: string[] = [];
    document.addEventListener("credential-fixture-canceled-status", (event) => {
      canceled = (event as CustomEvent<string[]>).detail;
    }, { once: true });
    document.dispatchEvent(new Event("credential-fixture-cancellations"));
    return canceled;
  });
}

async function expectVersionAdmission(page: Page, instance: Instance, rejected = false) {
  await expect.poll(async () => (await fixtureRequests(page)).filter(({ method }) => method === "GetVersion").at(-1))
    .toEqual({ instance, method: "GetVersion", matched: true, rejected });
}

function databaseVersion(page: Page) {
  return page.evaluate(async (name) => (await indexedDB.databases()).find((database) => database.name === name)?.version, databaseName);
}

function connected(page: Page) {
  return page.getByRole("status").filter({ hasText: /^Connected$/ });
}

async function enterToken(page: Page, instance: Instance, token = credentials[instance]) {
  await page.getByLabel("Bearer token", { exact: true }).fill(token);
  await page.getByRole("switch", { name: "Remember this device" }).check();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, instance);
  await expect(page.getByText("Saving this connection…", { exact: true })).toBeHidden();
}

function savedCredentialButton(page: Page) {
  return page.getByRole("button", { name: "Use saved credential", exact: true });
}

async function useSavedCredential(page: Page, instance: Instance) {
  await expect.poll(async () => (await page.getByLabel("Bearer token", { exact: true }).inputValue()).length).toBe(0);
  await savedCredentialButton(page).click();
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, instance);
}

async function manageInstances(page: Page) {
  if (await connected(page).isVisible()) {
    await page.getByRole("button", { name: "Current connection" }).click();
    await page.getByRole("menuitem", { name: "Manage instances", exact: true }).click();
  } else {
    await page.getByRole("link", { name: "Manage instances", exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: "Instances", exact: true })).toBeVisible();
}

function instanceName(instance: Instance) {
  return instance === "alpha" ? "Alpha" : "Beta";
}

async function selectInstance(page: Page, instance: Instance) {
  const name = instanceName(instance);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await row.getByRole("button", { name: "Use instance", exact: true }).click();
  await expect(page.getByText(`Selected instance ${name}`, { exact: true })).toBeVisible();
}

function forgetOneAction(page: Page) {
  return page.getByRole("menuitem", { name: "Forget saved credential", exact: true });
}

async function openInstanceActions(page: Page, instance: Instance) {
  await page.getByRole("button", { name: `Manage ${instanceName(instance)}`, exact: true }).click();
}

async function openInstanceEditor(page: Page, instance: Instance) {
  await openInstanceActions(page, instance);
  await page.getByRole("menuitem", { name: "Edit instance", exact: true }).click();
  return page.getByRole("dialog", { name: "Edit instance", exact: true });
}

async function openEnableDialog(page: Page) {
  await page.getByRole("button", { name: enableTitle, exact: true }).click();
  return page.getByRole("dialog", { name: enableTitle, exact: true });
}

function confirmEnable(dialog: Locator) {
  return dialog.getByRole("button", { name: "Enable and migrate", exact: true }).click();
}

async function seedInstances(page: Page, baseURL: string, alphaRevision?: string) {
  await page.goto("/");
  await page.evaluate(({ prefix, revision }) => localStorage.setItem("singdeck.profiles.v1", JSON.stringify([
    { id: "alpha", name: "Alpha", endpoint: `${prefix}alpha`, mode: "native", endpointRevision: revision },
    { id: "beta", name: "Beta", endpoint: `${prefix}beta`, mode: "native" },
  ])), { prefix: `${baseURL}${fixturePrefix}`, revision: alphaRevision });
  await page.reload();
}

function storedCredentialId(page: Page, instance: Instance) {
  return page.evaluate(({ name, instance }) => new Promise<string | undefined>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("profile-credentials", "readonly");
      const read = transaction.objectStore("profile-credentials").get("contents");
      transaction.oncomplete = () => {
        const records: Array<{ id: string; profileId: string }> | undefined = read.result?.records;
        db.close();
        resolve(records?.find(({ profileId }) => profileId === instance)?.id);
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error);
      };
    };
  }), { name: databaseName, instance });
}

function holdCredentialLock(page: Page) {
  return page.evaluateHandle(async (name) => {
    let unlock!: () => void;
    const held = new Promise<void>((resolve) => { unlock = resolve; });
    await new Promise<void>((acquired) => {
      void navigator.locks.request(name, () => {
        acquired();
        return held;
      });
    });
    return unlock;
  }, databaseName);
}

test("checks an empty credential store while another tab holds the lock", async ({ page, context, baseURL }) => {
  const peer = await context.newPage();
  await peer.goto(`${baseURL}/third-party-licenses.txt`);
  const release = await holdCredentialLock(peer);
  try {
    await page.goto("/");
    await expect(page.getByRole("switch", { name: "Remember this device" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
    expect(await databaseVersion(page)).toBeUndefined();
    expect(await fixtureRequests(page)).toEqual([]);
  } finally {
    await release.evaluate((unlock) => unlock());
    await release.dispose();
    await peer.close();
  }
});

test("remembers two opted-in instances and revokes credentials by profile or for the site", async ({ page, baseURL }) => {
  await seedInstances(page, baseURL!);
  await manageInstances(page);
  const enable = await openEnableDialog(page);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await expect.poll(() => databaseVersion(page)).toBe(2);
  expect(await fixtureRequests(page)).toEqual([]);

  await selectInstance(page, "alpha");
  await enterToken(page, "alpha");
  await manageInstances(page);
  await selectInstance(page, "beta");
  await enterToken(page, "beta");
  expect(await page.evaluate((tokens) => Object.values(localStorage).some((value) =>
    tokens.some((token) => value.includes(token)),
  ), Object.values(credentials))).toBe(false);
  await page.reload();
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "beta");
  expect(new Set((await fixtureRequests(page)).map(({ instance }) => instance))).toEqual(new Set(["beta"]));

  await manageInstances(page);
  await selectInstance(page, "alpha");
  await useSavedCredential(page, "alpha");
  await manageInstances(page);
  await selectInstance(page, "beta");
  await page.evaluate(() => document.dispatchEvent(new CustomEvent("credential-fixture-reject-version", { detail: "beta" })));
  await savedCredentialButton(page).click();
  await expect(page.getByText(/Authentication failed/)).toBeVisible();
  await expectVersionAdmission(page, "beta", true);
  await expect(savedCredentialButton(page)).toBeHidden();

  await manageInstances(page);
  await openInstanceActions(page, "beta");
  await expect(forgetOneAction(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await selectInstance(page, "alpha");
  await useSavedCredential(page, "alpha");

  await page.goto("/?after-rejection");
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  expect(await fixtureRequests(page)).toEqual([]);
  await manageInstances(page);
  await selectInstance(page, "beta");
  await enterToken(page, "beta");
  await manageInstances(page);
  await openInstanceActions(page, "alpha");
  await forgetOneAction(page).click();
  await openInstanceActions(page, "alpha");
  await expect(forgetOneAction(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await openInstanceActions(page, "beta");
  await expect(forgetOneAction(page)).toBeVisible();
  await page.keyboard.press("Escape");

  await selectInstance(page, "alpha");
  await enterToken(page, "alpha");
  await manageInstances(page);
  await openInstanceActions(page, "alpha");
  await expect(forgetOneAction(page)).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: forgetAllTitle, exact: true }).click();
  const forgetAll = page.getByRole("dialog", { name: forgetAllTitle, exact: true });
  await forgetAll.getByRole("button", { name: forgetAllTitle, exact: true }).click();
  await expect(forgetAll).toBeHidden();
  await expect(page.getByRole("heading", { name: "Instances", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: forgetAllTitle, exact: true })).toBeHidden();
  await page.goto("/?after-forget");
  await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  await expect(savedCredentialButton(page)).toBeHidden();
  expect(await fixtureRequests(page)).toEqual([]);
});

for (const action of ["Test connection", "Connect"]) {
  test(`${action} after cutover rejects a stale form that missed the notification`, async ({ page, context, baseURL }) => {
    await seedInstances(page, baseURL!);
    const stale = await context.newPage();
    const viewport = page.viewportSize();
    if (viewport) await stale.setViewportSize(viewport);
    await installFixture(stale);
    await stale.addInitScript(() => {
      window.addEventListener("storage", (event) => {
        if (event.key === "singdeck.profile-credentials.changed") event.stopImmediatePropagation();
      });
    });
    await stale.goto("/#/instances");
    await selectInstance(stale, "beta");
    const endpoint = stale.getByLabel("API endpoint", { exact: true });
    const draft = stale.getByLabel("Bearer token", { exact: true });
    const remember = stale.getByRole("switch", { name: "Remember this device" });
    await draft.fill("fixture-stale-private-draft");
    await remember.check();

    await manageInstances(page);
    const enable = await openEnableDialog(page);
    await confirmEnable(enable);
    await expect(enable).toBeHidden();
    await expect.poll(() => databaseVersion(page)).toBe(2);
    const edit = await openInstanceEditor(page, "beta");
    const updatedEndpoint = `${baseURL}${fixturePrefix}beta-updated`;
    await edit.getByLabel("API endpoint", { exact: true }).fill(updatedEndpoint);
    await edit.getByRole("button", { name: "Save instance", exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByText(updatedEndpoint, { exact: true })).toBeVisible();
    await expect(endpoint).toHaveValue(`${baseURL}${fixturePrefix}beta`);

    await stale.getByRole("button", { name: action, exact: true }).click();
    await expect(endpoint).toHaveValue(updatedEndpoint);
    await expect.poll(async () => (await draft.inputValue()).length).toBe(0);
    await expect(remember).not.toBeChecked();
    await expect(stale.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
    expect(await fixtureRequests(stale)).toEqual([]);
  });
}

test("keeps per-instance credentials when a stale legacy form asks to forget one", async ({ page, context, baseURL }) => {
  await seedInstances(page, baseURL!);
  await manageInstances(page);
  await selectInstance(page, "alpha");
  await enterToken(page, "alpha");
  await expect.poll(() => page.evaluate((name) => localStorage.getItem(name)?.startsWith("+") ?? false, databaseName)).toBe(true);

  const stale = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await stale.setViewportSize(viewport);
  await installFixture(stale);
  await stale.addInitScript(() => {
    window.addEventListener("storage", (event) => {
      if (event.key === "singdeck.profile-credentials.changed") event.stopImmediatePropagation();
    });
  });
  await stale.goto("/");
  await expect(connected(stale)).toBeVisible();
  await manageInstances(stale);
  await selectInstance(stale, "beta");
  const singularForget = stale.getByRole("button", { name: "Forget saved connection", exact: true });
  await expect(singularForget).toBeVisible();

  await manageInstances(page);
  const enable = await openEnableDialog(page);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await selectInstance(page, "beta");
  await enterToken(page, "beta");
  await expect(singularForget).toBeVisible();
  await singularForget.click();
  await expect(stale.getByText(/Saved instance storage changed in another tab/)).toBeVisible();
  await expect(singularForget).toBeHidden();

  await page.reload();
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "beta");
  await manageInstances(page);
  await selectInstance(page, "alpha");
  await useSavedCredential(page, "alpha");
});

for (const { cause, replace } of [
  { cause: "disconnect", replace: false },
  { cause: "authentication rejection", replace: false },
  { cause: "disconnect", replace: true },
  { cause: "revocation lock timeout", replace: false },
]) {
  const timesOut = cause === "revocation lock timeout";
  const title = replace
    ? "preserves a replacement credential when the original legacy workspace disconnects"
    : `revokes the migrated credential after ${cause} in the original legacy workspace`;
  test(title, async ({ page, context, baseURL }) => {
    await seedInstances(page, baseURL!, "1".repeat(32));
    const peer = await context.newPage();
    const viewport = page.viewportSize();
    if (viewport) await peer.setViewportSize(viewport);
    await installFixture(peer);
    // Finish the peer's startup before the original tab saves a credential.
    await peer.goto("/#/instances");
    await expect(peer.getByRole("button", { name: enableTitle, exact: true })).toBeVisible();

    await manageInstances(page);
    await selectInstance(page, "alpha");
    await enterToken(page, "alpha");
    expect(await databaseVersion(page)).toBe(1);
    await expect.poll(() => page.evaluate((name) => localStorage.getItem(name)?.startsWith("+") ?? false, databaseName)).toBe(true);
    const legacyId = await page.evaluate((name) => localStorage.getItem(name)?.slice(1), databaseName);
    expect(Boolean(legacyId)).toBe(true);
    await expect.poll(async () => (await fixtureRequests(page)).some(({ method }) => method === "GetStartedAt")).toBe(true);
    const versionRequests = (await fixtureRequests(page)).filter(({ method }) => method === "GetVersion");

    expect(await fixtureRequests(peer)).toEqual([]);
    const enable = await openEnableDialog(peer);
    await confirmEnable(enable);
    await expect(enable).toBeHidden();
    await expect.poll(() => databaseVersion(peer)).toBe(2);
    expect(await storedCredentialId(peer, "alpha") === legacyId).toBe(true);
    await selectInstance(peer, "beta");
    await enterToken(peer, "beta");
    const betaId = await storedCredentialId(peer, "beta");
    expect(Boolean(betaId) && betaId !== legacyId).toBe(true);
    let replacementId: string | undefined;
    if (replace) {
      await manageInstances(peer);
      await selectInstance(peer, "alpha");
      await enterToken(peer, "alpha");
      replacementId = await storedCredentialId(peer, "alpha");
      expect(Boolean(replacementId) && replacementId !== legacyId).toBe(true);
    }
    await expect(connected(page)).toBeVisible();
    expect((await fixtureRequests(page)).filter(({ method }) => method === "GetVersion")).toEqual(versionRequests);

    if (cause === "disconnect" || timesOut) {
      const release = timesOut ? await holdCredentialLock(peer) : undefined;
      try {
        if (timesOut) await page.evaluate((id) => {
          const setItem = Storage.prototype.setItem;
          const timeout = AbortSignal.timeout;
          let denied = false;
          Storage.prototype.setItem = function (key, value) {
            if (key === `singdeck.profile-credentials.revoked.${id}` && value === "1") {
              Storage.prototype.setItem = setItem;
              denied = true;
              throw new DOMException("Fixture denied revocation marker", "QuotaExceededError");
            }
            setItem.call(this, key, value);
          };
          AbortSignal.timeout = (ms) => {
            const signal = timeout.call(AbortSignal, ms);
            if (denied && ms === 3000) {
              AbortSignal.timeout = timeout;
              signal.addEventListener("abort", () => {
                document.documentElement.dataset.revocationDeadline = "expired";
              }, { once: true });
            }
            return signal;
          };
        }, legacyId);
        await page.getByRole("button", { name: "Current connection" }).click();
        await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
        if (timesOut) {
          await expect(page.locator("html")).toHaveAttribute("data-revocation-deadline", "expired", { timeout: 10_000 });
          expect(await storedCredentialId(peer, "alpha") === legacyId).toBe(true);
        }
      } finally {
        if (release) {
          await release.evaluate((unlock) => unlock());
          await release.dispose();
        }
      }
      await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
      if (timesOut) await expect.poll(async () => await storedCredentialId(peer, "alpha") === undefined).toBe(true);
    } else {
      await page.evaluate(() => {
        document.dispatchEvent(new CustomEvent("credential-fixture-reject-version", { detail: "alpha" }));
        document.dispatchEvent(new Event("credential-fixture-reject-status"));
      });
      await expectVersionAdmission(page, "alpha", true);
    }

    await peer.goto("/?after-legacy-revocation");
    await expect(connected(peer)).toBeVisible();
    await expectVersionAdmission(peer, replace ? "alpha" : "beta");
    expect(await storedCredentialId(peer, "beta") === betaId).toBe(true);
    if (replace) {
      expect(await storedCredentialId(peer, "alpha") === replacementId).toBe(true);
      return;
    }
    await manageInstances(peer);
    await openInstanceActions(peer, "alpha");
    await expect(forgetOneAction(peer)).toHaveCount(0);
    await peer.keyboard.press("Escape");
    await selectInstance(peer, "alpha");
    await expect(savedCredentialButton(peer)).toBeHidden();
    expect((await fixtureRequests(peer)).some(({ instance }) => instance === "alpha")).toBe(false);
  });
}

test("rejects a stale instance editor after its tab refreshes into per-instance storage", async ({ page, context, baseURL }) => {
  await seedInstances(page, baseURL!);
  await manageInstances(page);
  const legacyEnable = page.getByText(enableTitle, { exact: true });
  await expect(legacyEnable).toBeVisible();
  const staleEditor = await openInstanceEditor(page, "beta");
  const staleEndpoint = staleEditor.getByLabel("API endpoint", { exact: true });
  const draftEndpoint = `${baseURL}${fixturePrefix}beta-draft`;
  await staleEndpoint.fill(draftEndpoint);

  const peer = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await peer.setViewportSize(viewport);
  await peer.goto("/#/instances");
  const enable = await openEnableDialog(peer);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await expect.poll(() => databaseVersion(peer)).toBe(2);
  const peerEditor = await openInstanceEditor(peer, "beta");
  const newEndpoint = `${baseURL}${fixturePrefix}beta-updated`;
  await peerEditor.getByLabel("API endpoint", { exact: true }).fill(newEndpoint);
  await peerEditor.getByRole("button", { name: "Save instance", exact: true }).click();
  await expect(peerEditor).toBeHidden();

  await expect(legacyEnable).toHaveCount(0);
  await expect(staleEndpoint).toHaveValue(draftEndpoint);
  await staleEditor.getByRole("button", { name: "Save instance", exact: true }).click();
  await expect(staleEditor.getByRole("alert")).toContainText("This instance is no longer available.");
  await staleEditor.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.reload();
  await expect(page.getByText(newEndpoint, { exact: true })).toBeVisible();
  await expect(page.getByText(draftEndpoint, { exact: true })).toHaveCount(0);
  expect(await fixtureRequests(page)).toEqual([]);
});

test("tests and connects manually when IndexedDB and Web Storage reads fail", async ({ page, baseURL }) => {
  await page.goto("/");
  await expect(page.getByRole("switch", { name: "Remember this device" })).toBeVisible();
  await page.addInitScript(() => {
    const denyStorage = () => { throw new DOMException("Fixture denied storage", "SecurityError"); };
    indexedDB.open = denyStorage;
    Storage.prototype.getItem = denyStorage;
  });
  await page.reload();

  await expect(page.getByRole("switch", { name: "Remember this device" })).toBeHidden();
  await page.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}alpha`);
  await page.getByLabel("Bearer token", { exact: true }).fill(credentials.alpha);
  await page.getByRole("button", { name: "Test connection", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Connection verified: sing-box 1.14.0 · API 4." })).toBeVisible();
  await expectVersionAdmission(page, "alpha");
  const afterTest = (await fixtureRequests(page)).filter(({ method }) => method === "GetVersion").length;
  await expect(page.getByRole("switch", { name: "Remember this device" })).toBeHidden();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");
  expect((await fixtureRequests(page)).filter(({ method }) => method === "GetVersion").length).toBeGreaterThan(afterTest);
});

test("keeps the v1 credential when the migration transaction aborts and retries explicitly", async ({ page, baseURL }) => {
  await page.goto("/");
  await page.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}alpha`);
  await enterToken(page, "alpha");
  await expect.poll(() => databaseVersion(page)).toBe(1);
  await expect.poll(() => page.evaluate((name) => localStorage.getItem(name)?.startsWith("+") ?? false, databaseName)).toBe(true);
  await page.evaluate(() => {
    const deleteRecord = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      const request = deleteRecord.call(this, key);
      if (this.name === "connections" && this.transaction.mode === "versionchange" && key === "active") {
        IDBObjectStore.prototype.delete = deleteRecord;
        this.transaction.abort();
      }
      return request;
    };
  });

  await manageInstances(page);
  let dialog = await openEnableDialog(page);
  const beforeMigration = await fixtureRequests(page);
  await confirmEnable(dialog);
  await expect(dialog.getByRole("alert")).toHaveText("Could not enable per-instance credentials. Reopen this dialog and try again.");
  expect(await databaseVersion(page)).toBe(1);
  expect(await fixtureRequests(page)).toEqual(beforeMigration);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.goto("/?after-interruption");
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");

  await manageInstances(page);
  dialog = await openEnableDialog(page);
  const beforeRetry = await fixtureRequests(page);
  await confirmEnable(dialog);
  await expect(dialog).toBeHidden();
  await expect.poll(() => databaseVersion(page)).toBe(2);
  expect(await fixtureRequests(page)).toEqual(beforeRetry);
  await page.goto("/?after-migration");
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");
});

test("migrates and forward-recovers a credential from the published v0.9.0 app", async ({ page, context, baseURL }) => {
  test.skip(!legacyDist, "Set SINGDECK_LEGACY_DIST to the extracted v0.9.0 production release.");
  const legacyRoot = resolve(legacyDist!);
  await access(resolve(legacyRoot, "index.html"));
  await context.route(`**${legacyPath}**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname.slice(legacyPath.length);
    const asset = resolve(legacyRoot, decodeURIComponent(pathname || "index.html"));
    if (!asset.startsWith(`${legacyRoot}${sep}`)) throw new Error("Unexpected legacy asset path");
    await route.fulfill({ path: asset });
  });

  const legacy = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await legacy.setViewportSize(viewport);
  await installFixture(legacy);
  await legacy.goto(legacyPath);
  await legacy.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}alpha`);
  await enterToken(legacy, "alpha");
  await expect.poll(() => legacy.evaluate((name) => localStorage.getItem(name)?.startsWith("+") ?? false, databaseName)).toBe(true);
  await expect.poll(() => databaseVersion(legacy)).toBe(1);

  await page.goto("/");
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");
  await manageInstances(page);
  const dialog = await openEnableDialog(page);
  const previous = await fixtureRequests(page);
  await confirmEnable(dialog);
  await expect(dialog).toBeHidden();
  await expect.poll(() => databaseVersion(page)).toBe(2);
  expect(await fixtureRequests(page)).toEqual(previous);

  await page.goto("/?new-build-after-migration");
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");

  await legacy.goto(`${legacyPath}?after-migration`);
  await expect(legacy.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  expect(await fixtureRequests(legacy)).toEqual([]);
  await legacy.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}alpha`);
  await legacy.evaluate(() => document.dispatchEvent(new Event("credential-fixture-allow-manual-rollback")));
  await enterToken(legacy, "alpha", rollbackCredential);
  await legacy.reload();
  await expect(legacy.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
  expect(await fixtureRequests(legacy)).toEqual([]);
  await expect.poll(() => databaseVersion(legacy)).toBe(2);

  await page.goto("/?after-rollback");
  await expect(connected(page)).toBeVisible();
  await expectVersionAdmission(page, "alpha");
  expect(new Set((await fixtureRequests(page)).map(({ instance }) => instance))).toEqual(new Set(["alpha"]));
});

function savedRecordReferences(page: Page) {
  return page.evaluate((name) => new Promise<{ profileId: string; id: string; available: boolean }[]>((resolve, reject) => {
    const open = indexedDB.open(name, 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction("profile-credentials", "readonly");
      const request = transaction.objectStore("profile-credentials").get("contents");
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result.records.map(({ profileId, id }: { profileId: string; id: string }) => ({
          profileId,
          id,
          available: localStorage.getItem(`singdeck.profile-credentials.revoked.${id}`) === "0",
        })));
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  }), databaseName);
}

test("stays in Demo without daemon requests when another tab enables the vault", async ({ page, context, baseURL }) => {
  await seedInstances(page, baseURL!);
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  const mockMode = page.getByText("Mock mode", { exact: true });
  await expect(mockMode).toBeVisible();
  await manageInstances(page);
  const legacyEnable = page.getByRole("button", { name: enableTitle, exact: true });
  await expect(legacyEnable).toBeVisible();

  const peer = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await peer.setViewportSize(viewport);
  await peer.goto("/#/instances");
  const enable = await openEnableDialog(peer);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await expect.poll(() => databaseVersion(peer)).toBe(2);

  await expect(legacyEnable).toBeHidden();
  await expect.soft(mockMode).toBeVisible();
  expect(await fixtureRequests(page)).toEqual([]);
});

test("keeps v2 persistence untouched during manual use without Web Locks", async ({ page, context, baseURL }) => {
  await seedInstances(page, baseURL!);
  await manageInstances(page);
  const enable = await openEnableDialog(page);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await selectInstance(page, "alpha");
  await enterToken(page, "alpha");
  await expect.poll(() => savedRecordReferences(page)).toEqual([
    { profileId: "alpha", id: expect.any(String), available: true },
  ]);
  const readRoster = () => page.evaluate(() => localStorage.getItem("singdeck.profiles.v2"));
  const savedRoster = await readRoster();
  expect(savedRoster).not.toBeNull();
  const savedRecords = await savedRecordReferences(page);

  const lockless = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await lockless.setViewportSize(viewport);
  await installFixture(lockless);
  await lockless.addInitScript(() => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  });
  await lockless.goto("/");
  const connect = lockless.getByRole("button", { name: "Connect", exact: true });
  const endpoint = lockless.getByLabel("API endpoint", { exact: true });
  const token = lockless.getByLabel("Bearer token", { exact: true });
  const remember = lockless.getByRole("switch", { name: "Remember this device" });
  const manualEndpoint = `${baseURL}${fixturePrefix}beta`;
  await expect(remember).toBeHidden();
  await endpoint.fill(manualEndpoint);
  await token.fill(credentials.beta);
  await connect.click();
  await expect.poll(async () => (await token.inputValue()).length).toBe(0);
  await expect(connect).toBeEnabled();
  expect(await fixtureRequests(lockless)).toEqual([]);

  await endpoint.fill(manualEndpoint);
  await token.fill(credentials.beta);
  await connect.click();
  await expect(connected(lockless)).toBeVisible();
  await expectVersionAdmission(lockless, "beta");
  expect.soft(await readRoster()).toBe(savedRoster);
  expect.soft(await savedRecordReferences(page)).toEqual(savedRecords);

  await manageInstances(lockless);
  const add = lockless.getByRole("button", { name: "Add instance", exact: true });
  if (await add.isEnabled()) {
    await add.click();
    const editor = lockless.getByRole("dialog", { name: "Add instance", exact: true });
    await editor.getByLabel("Instance name", { exact: true }).fill("Lockless write");
    await editor.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}beta-other`);
    await editor.getByRole("button", { name: "Save instance", exact: true }).click();
    await expect.soft(editor.getByRole("alert")).toBeVisible();
  }
  expect(await readRoster()).toBe(savedRoster);
  expect(await savedRecordReferences(page)).toEqual(savedRecords);
});

test("preserves a replacement credential when a stale row forgets its prior record", async ({ page, context, baseURL }) => {
  await seedInstances(page, baseURL!);
  await manageInstances(page);
  const enable = await openEnableDialog(page);
  await confirmEnable(enable);
  await expect(enable).toBeHidden();
  await selectInstance(page, "alpha");
  await enterToken(page, "alpha");
  await expect.poll(() => savedRecordReferences(page)).toEqual([
    { profileId: "alpha", id: expect.any(String), available: true },
  ]);
  const [previous] = await savedRecordReferences(page);

  const stale = await context.newPage();
  const viewport = page.viewportSize();
  if (viewport) await stale.setViewportSize(viewport);
  await installFixture(stale);
  await stale.addInitScript(() => {
    window.addEventListener("storage", (event) => event.stopImmediatePropagation());
  });
  await stale.goto("/");
  await expect(connected(stale)).toBeVisible();
  await manageInstances(stale);
  await openInstanceActions(stale, "alpha");
  await expect(forgetOneAction(stale)).toBeVisible();

  await manageInstances(page);
  await selectInstance(page, "beta");
  await manageInstances(page);
  await selectInstance(page, "alpha");
  await page.evaluate(() => document.dispatchEvent(new Event("credential-fixture-allow-manual-rollback")));
  await enterToken(page, "alpha", rollbackCredential);
  await expect.poll(async () => (await savedRecordReferences(page))[0]?.id).not.toBe(previous.id);
  const replacement = await savedRecordReferences(page);
  expect(replacement).toEqual([{ profileId: "alpha", id: expect.any(String), available: true }]);

  await expect(forgetOneAction(stale)).toBeVisible();
  await forgetOneAction(stale).click();
  await page.evaluate((name) => navigator.locks.request(name, () => {}), databaseName);
  expect(await savedRecordReferences(page)).toEqual(replacement);
});

for (const { revised, temporary, contended } of [
  { revised: "alpha", temporary: false, contended: false },
  { revised: "alpha", temporary: true, contended: false },
  { revised: "beta", temporary: false, contended: false },
  { revised: "alpha", temporary: false, contended: true },
] as const) {
  const title = contended
    ? "peer v2 endpoint edit survives a contended observer read"
    : revised === "beta"
      ? "peer v2 endpoint edit keeps the unrelated live workspace"
      : `peer v2 endpoint edit ends the live ${temporary ? "temporary" : "saved"} binding`;
  test(title, async ({ page, context, baseURL }) => {
    if (contended) await page.addInitScript((name) => {
      let popup: Window | null = null;
      let endpoint: string | undefined;
      let observeObserverLock = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const request = navigator.locks.request.bind(navigator.locks);
      Object.defineProperty(navigator.locks, "request", {
        value: (key: string, options: LockOptions | LockGrantedCallback<unknown>, callback?: LockGrantedCallback<unknown>) => {
          if (typeof options === "function") return request(key, options);
          const signal = options.signal;
          if (key === name && observeObserverLock && signal) {
            signal.addEventListener("abort", () => {
              if (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" &&
                document.documentElement.dataset.bindingPeerLock === "held") {
                observeObserverLock = false;
                document.documentElement.dataset.observerLock = "expired";
              }
            }, { once: true });
          }
          return request(key, options, callback!);
        },
      });
      document.addEventListener("credential-fixture-open-lock-peer", (event) => {
        endpoint = (event as CustomEvent<string>).detail;
        popup = window.open("/third-party-licenses.txt");
      }, { once: true });
      document.addEventListener("credential-fixture-release-peer-lock", release, { once: true });
      window.addEventListener("storage", (event) => {
        if (event.key !== "singdeck.profiles.v2" || !endpoint || !event.newValue?.includes(endpoint) || !popup) return;
        endpoint = undefined;
        observeObserverLock = true;
        // Queue the other tab before the app starts its asynchronous storage refresh.
        void popup.navigator.locks.request(name, async () => {
          document.documentElement.dataset.bindingPeerLock = "held";
          await held;
          document.documentElement.dataset.bindingPeerLock = "released";
        });
      });
    }, databaseName);
    await seedInstances(page, baseURL!, "1".repeat(32));
    await manageInstances(page);
    const enable = await openEnableDialog(page);
    await confirmEnable(enable);
    await expect(enable).toBeHidden();
    await expect.poll(() => databaseVersion(page)).toBe(2);

    const peer = await context.newPage();
    const viewport = page.viewportSize();
    if (viewport) await peer.setViewportSize(viewport);
    await installFixture(peer);
    await peer.goto("/#/instances");
    await expect(peer.getByRole("button", { name: "Add instance", exact: true })).toBeEnabled();
    await expect(peer.getByRole("button", { name: enableTitle, exact: true })).toBeHidden();

    await selectInstance(page, "alpha");
    const admitted: Instance = temporary ? "beta" : "alpha";
    if (temporary) {
      const restoreWrites = await page.evaluateHandle(() => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === "singdeck.profiles.v2") throw new DOMException("Fixture denied roster write", "QuotaExceededError");
          setItem.call(this, key, value);
        };
        return () => { Storage.prototype.setItem = setItem; };
      });
      try {
        await page.getByLabel("API endpoint", { exact: true }).fill(`${baseURL}${fixturePrefix}${admitted}`);
        await page.getByLabel("Bearer token", { exact: true }).fill(credentials[admitted]);
        await page.getByRole("button", { name: "Connect", exact: true }).click();
        await expect(connected(page)).toBeVisible();
        await expectVersionAdmission(page, admitted);
      } finally {
        await restoreWrites.evaluate((restore) => restore());
        await restoreWrites.dispose();
      }
    } else {
      await enterToken(page, admitted);
      await expect.poll(async () => Boolean(await storedCredentialId(page, "alpha"))).toBe(true);
    }
    await expect.poll(async () => (await fixtureRequests(page)).filter(({ method }) => method === "SubscribeStatus"))
      .toEqual([{ instance: admitted, method: "SubscribeStatus", matched: true, rejected: false }]);
    expect(await canceledStatusSubscriptions(page)).toEqual([]);
    await expect.poll(async () => (await fixtureRequests(page)).some(({ method }) => method === "GetStartedAt")).toBe(true);
    const versionRequests = (await fixtureRequests(page)).filter(({ method }) => method === "GetVersion");

    const revisedEndpoint = `${baseURL}${fixturePrefix}${revised}-updated`;
    await page.evaluate((updatedEndpoint) => {
      window.addEventListener("storage", (event) => {
        if (event.key === "singdeck.profile-credentials.changed" &&
          localStorage.getItem("singdeck.profiles.v2")?.includes(updatedEndpoint))
          document.documentElement.dataset.peerRoster = "committed";
      });
    }, revisedEndpoint);
    const editor = await openInstanceEditor(peer, revised);
    const endpoint = editor.getByLabel("API endpoint", { exact: true });
    await expect(endpoint).toHaveValue(`${baseURL}${fixturePrefix}${revised}`);
    await endpoint.fill(revisedEndpoint);
    let popup: Page | undefined;
    try {
      if (contended) {
        const opened = page.waitForEvent("popup");
        await page.evaluate((detail) => document.dispatchEvent(new CustomEvent("credential-fixture-open-lock-peer", { detail })), revisedEndpoint);
        popup = await opened;
        await popup.waitForLoadState("domcontentloaded");
        await page.bringToFront();
      }
      await editor.getByRole("button", { name: "Save instance", exact: true }).click();
      await expect(editor).toBeHidden();
      await expect(page.locator("html")).toHaveAttribute("data-peer-roster", "committed");
      if (popup) {
        await expect(page.locator("html")).toHaveAttribute("data-binding-peer-lock", "held");
        await expect(page.locator("html")).toHaveAttribute("data-observer-lock", "expired", { timeout: 10_000 });
        await expect(connected(page)).toBeVisible();
        expect(await canceledStatusSubscriptions(page)).toEqual([]);
        await page.evaluate(() => document.dispatchEvent(new Event("credential-fixture-release-peer-lock")));
        await expect(page.locator("html")).toHaveAttribute("data-binding-peer-lock", "released");
      }

      if (revised === "alpha") {
        await expect.poll(() => canceledStatusSubscriptions(page)).toEqual([admitted]);
        await expect(page.getByLabel("API endpoint", { exact: true })).toHaveValue(revisedEndpoint);
        await expect.poll(async () => (await page.getByLabel("Bearer token", { exact: true }).inputValue()).length).toBe(0);
        await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
      } else {
        await manageInstances(page);
        await expect(page.getByText(revisedEndpoint, { exact: true })).toBeVisible();
        await expect(connected(page)).toBeVisible();
        expect(await canceledStatusSubscriptions(page)).toEqual([]);
      }
      const requests = await fixtureRequests(page);
      expect(requests.some(({ instance }) => instance === `${revised}-updated`)).toBe(false);
      expect(requests.filter(({ method }) => method === "GetVersion")).toEqual(versionRequests);
    } finally {
      if (popup) await popup.close();
    }
  });
}

for (const transient of [true, false]) {
  test(`credential migration handles a ${transient ? "transient" : "persistent"} v1 IndexedDB block`, async ({ page, baseURL }) => {
    await seedInstances(page, baseURL!);
    await manageInstances(page);
    await selectInstance(page, "alpha");
    await enterToken(page, "alpha");
    await expect.poll(() => page.evaluate((name) => localStorage.getItem(name)?.startsWith("+") ?? false, databaseName)).toBe(true);
    const legacyId = await page.evaluate((name) => localStorage.getItem(name)?.slice(1), databaseName);
    expect(Boolean(legacyId)).toBe(true);
    await manageInstances(page);

    const holder = await page.evaluateHandle(({ name, transient }) => new Promise<() => void>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.open = (databaseName, version) => {
          const attempt = open(databaseName, version);
          if (databaseName === name && version === 2) {
            attempt.addEventListener("blocked", () => {
              document.documentElement.dataset.migrationBlocked = "true";
              if (transient) database.close();
            }, { once: true });
            attempt.addEventListener("error", () => {
              document.documentElement.dataset.migrationOpenError = attempt.error?.name;
            }, { once: true });
          }
          return attempt;
        };
        resolve(() => database.close());
      };
    }), { name: databaseName, transient });
    const beforeMigration = await fixtureRequests(page);
    try {
      let enable = await openEnableDialog(page);
      await confirmEnable(enable);
      await expect(page.locator("html")).toHaveAttribute("data-migration-blocked", "true");
      if (!transient) {
        await expect(enable.getByRole("button", { name: "Enable and migrate", exact: true })).toBeDisabled();
        await expect(enable.getByRole("alert")).toBeVisible({ timeout: 8_000 });
        await holder.evaluate((close) => close());
        await expect(page.locator("html")).toHaveAttribute("data-migration-open-error", "AbortError");
        expect(await databaseVersion(page)).toBe(1);
        expect(await page.evaluate(({ name, id }) => new Promise<boolean>((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onupgradeneeded = () => request.transaction?.abort();
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction("connections", "readonly");
            const read = transaction.objectStore("connections").get("active");
            transaction.onabort = () => { database.close(); reject(transaction.error); };
            transaction.oncomplete = () => {
              const preserved = database.version === 1 && read.result?.id === id &&
                localStorage.getItem(name) === `+${id}` && localStorage.getItem("singdeck.profiles.v2") === null;
              database.close();
              resolve(preserved);
            };
          };
        }), { name: databaseName, id: legacyId })).toBe(true);
        expect(await fixtureRequests(page)).toEqual(beforeMigration);
        await enable.getByRole("button", { name: "Cancel", exact: true }).click();
        enable = await openEnableDialog(page);
        await confirmEnable(enable);
      }
      await expect(enable).toBeHidden();
      await expect.poll(() => databaseVersion(page)).toBe(2);
      expect(await storedCredentialId(page, "alpha") === legacyId).toBe(true);
      expect(await fixtureRequests(page)).toEqual(beforeMigration);
    } finally {
      await holder.evaluate((close) => close());
      await holder.dispose();
    }
  });
}

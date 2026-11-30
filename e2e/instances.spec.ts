import { expect, test, type Page } from "@playwright/test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  ConnectionEventsSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedAtSchema,
  StatusSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

const alphaEndpoint = "http://127.0.0.1:19083";
const betaEndpoint = "http://127.0.0.1:19084";
const profileKey = "singdeck.profiles.v1";
const rememberedKey = "singdeck.remembered-connection";
const rpcPrefix = "/daemon.StartedService/";

test.use({ trace: "off" });

function frame(data: Uint8Array = new Uint8Array(), flag = 0) {
  const payload = new Uint8Array(data.length + 5);
  const header = new DataView(payload.buffer);
  header.setUint8(0, flag);
  header.setUint32(1, data.length);
  payload.set(data, 5);
  return Array.from(payload);
}

async function useInstanceFixture(page: Page) {
  const frames = {
    GetVersion: frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 }))),
    GetStartedAt: frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1n }))),
    SubscribeStatus: frame(toBinary(StatusSchema, create(StatusSchema, { memory: 1024n }))),
    SubscribeServiceStatus: frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED }))),
    SubscribeConnections: frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true }))),
  };
  await page.addInitScript(({ prefix, frames, empty, trailer, denied }) => {
    const requests: string[] = [];
    document.addEventListener("fixture-instance-requests", () => {
      document.dispatchEvent(new CustomEvent("fixture-instance-request-results", { detail: [...requests] }));
    });
    const fetchActual = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
      if (!url.pathname.includes(prefix)) return fetchActual(input, init);
      requests.push(url.pathname);
      if (url.origin !== location.origin || !url.pathname.startsWith("/instance-fixture/"))
        throw new TypeError("Unexpected RPC endpoint in instance fixture");
      const method = url.pathname.split(prefix)[1];
      const bytes = Uint8Array.from(frames[method as keyof typeof frames] ?? empty);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      signal?.throwIfAborted();
      const headers = { "content-type": "application/grpc-web+proto" };
      let stop = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          if (!method.startsWith("Subscribe")) {
            controller.enqueue(Uint8Array.from(trailer));
            controller.close();
            return;
          }
          const timer = method === "SubscribeStatus" ? setInterval(() => controller.enqueue(bytes), 200) : undefined;
          const abort = () => {
            stop();
            controller.error(signal?.reason);
          };
          const finishStatus = () => {
            stop();
            controller.enqueue(Uint8Array.from(denied));
            controller.close();
          };
          stop = () => {
            clearInterval(timer);
            signal?.removeEventListener("abort", abort);
            document.removeEventListener("fixture-instance-status-denied", finishStatus);
          };
          signal?.addEventListener("abort", abort, { once: true });
          if (method === "SubscribeStatus")
            document.addEventListener("fixture-instance-status-denied", finishStatus, { once: true });
        },
        cancel: () => stop(),
      });
      return new Response(stream, { headers });
    };
  }, {
    prefix: rpcPrefix,
    frames,
    empty: frame(),
    trailer: frame(new TextEncoder().encode("grpc-status: 0\r\n"), 128),
    denied: frame(new TextEncoder().encode("grpc-status: 7\r\n"), 128),
  });
}

function fixtureRequests(page: Page) {
  return page.evaluate(() => {
    let paths: string[] = [];
    document.addEventListener("fixture-instance-request-results", (event) => {
      paths = (event as CustomEvent<string[]>).detail;
    }, { once: true });
    document.dispatchEvent(new Event("fixture-instance-requests"));
    return paths;
  });
}

async function seedFixtureProfiles(page: Page, entries: Array<{ id: string; name: string; endpoint: string }>) {
  await page.goto("/");
  await page.evaluate(([key, entries]) => localStorage.setItem(key, JSON.stringify(entries.map((entry) => ({
    ...entry, mode: "native",
  })))), [profileKey, entries] as const);
  await page.reload();
}

function confirmedSelection(page: Page) {
  return page.evaluate((key) => {
    const value = localStorage.getItem(key);
    return value?.startsWith("+") && localStorage.getItem(`${key}.revoked.${value.slice(1)}`) !== "1" ? value : null;
  }, rememberedKey);
}

function connectButton(page: Page) {
  return page.getByRole("button", { name: "Connect", exact: true });
}

function connectedStatus(page: Page) {
  return page.getByRole("status").filter({ hasText: /^Connected$/ });
}

function tokenLength(page: Page) {
  return page.getByLabel("Bearer token", { exact: true }).inputValue().then((value) => value.length);
}

async function addInstance(page: Page, name: string, endpoint: string) {
  await page.getByRole("button", { name: "Add instance" }).click();
  const dialog = page.getByRole("dialog", { name: "Add instance" });
  await dialog.getByLabel("Instance name").fill(name);
  await dialog.getByLabel("API endpoint").fill(endpoint);
  await dialog.getByRole("button", { name: "Save instance" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function chooseAction(page: Page, name: string, action: string) {
  await page.getByRole("button", { name: `Manage ${name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

async function editInstanceEndpoint(page: Page, name: string, endpoint: string) {
  await chooseAction(page, name, "Edit instance");
  const editor = page.getByRole("dialog", { name: "Edit instance" });
  await editor.getByLabel("API endpoint", { exact: true }).fill(endpoint);
  await editor.getByRole("button", { name: "Save instance", exact: true }).click();
  await expect(editor).toBeHidden();
}

test("manages a persisted instance roster and switches to a fresh connection form", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const requests: string[] = [];
  page.on("request", (request) => {
    if ([alphaEndpoint, betaEndpoint].some((endpoint) => request.url().startsWith(endpoint)))
      requests.push(request.url());
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Manage instances" }).click();
  await expect(page.getByRole("heading", { name: "Instances", exact: true })).toBeFocused();
  await addInstance(page, "Alpha", alphaEndpoint);
  await addInstance(page, "Beta", betaEndpoint);

  await chooseAction(page, "Alpha", "Edit instance");
  const editor = page.getByRole("dialog", { name: "Edit instance" });
  await editor.getByLabel("Instance name").fill("Alpha edited");
  await editor.getByLabel("Group", { exact: true }).fill("Home");
  await editor.getByLabel("Tags (comma-separated)").fill("IPv6, Edge");
  await editor.getByRole("button", { name: "Save instance" }).click();
  await expect(editor).toBeHidden();
  const alpha = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Alpha edited", exact: true }),
  });
  await expect(alpha.getByText("Home", { exact: true })).toBeVisible();
  await expect(alpha.getByText("Edge", { exact: true })).toBeVisible();
  await chooseAction(page, "Alpha edited", "Add favorite");
  await expect(alpha.getByRole("img", { name: "Favorite" })).toBeVisible();

  await chooseAction(page, "Beta", "Make default");
  await chooseAction(page, "Beta", "Move earlier");
  const cardView = page.getByRole("radio", { name: "Instance card view" });
  await cardView.click();
  await expect(cardView).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => innerWidth),
  );

  await page.reload();
  const headings = page.getByRole("list", { name: "Instances", exact: true }).getByRole("heading", { level: 2 });
  await expect(headings).toHaveText(["sing-box instance", "Beta", "Alpha edited"]);
  await expect(alpha.getByRole("img", { name: "Favorite" })).toBeVisible();
  await page.getByRole("link", { name: "Back to connection" }).click();
  await expect(page.getByLabel("API endpoint")).toHaveValue(betaEndpoint);

  await page.getByRole("button", { name: "Explore demo" }).click();
  await expect(page.getByText("Mock mode")).toBeVisible();
  await page.getByRole("button", { name: "Current connection" }).click();
  await page.getByRole("menuitem", { name: "Alpha edited" }).click();
  await expect(page.getByLabel("API endpoint")).toHaveValue(alphaEndpoint);
  await expect(page.getByLabel("Bearer token")).toHaveValue("");

  await page.getByRole("link", { name: "Manage instances" }).click();
  await chooseAction(page, "Alpha edited", "Remove instance");
  const removal = page.getByRole("dialog", { name: "Remove instance" });
  await removal.getByRole("button", { name: "Remove instance" }).click();
  await expect(alpha).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Beta", exact: true })).toBeVisible();
  expect(requests).toHaveLength(0);
});

test("switching after a failed remember attempt releases its pending selection", async ({ page, baseURL }) => {
  await page.route("**/daemon.StartedService/GetVersion", (route) => route.fulfill({ status: 403 }));
  await page.goto("/");
  await page.getByRole("link", { name: "Manage instances" }).click();
  await addInstance(page, "Spare", baseURL!);
  await page.getByRole("link", { name: "Back to connection" }).click();
  await page.getByLabel("API endpoint").fill(baseURL!);
  await page.getByRole("switch", { name: "Remember this device" }).check();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Connection failed" })).toBeVisible();

  await page.getByRole("link", { name: "Manage instances" }).click();
  const spare = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Spare", exact: true }) });
  await spare.getByRole("button", { name: "Use instance" }).click();
  await page.getByRole("link", { name: "Manage instances" }).click();
  await chooseAction(page, "Spare", "Remove instance");
  await page.getByRole("dialog").getByRole("button", { name: "Remove instance" }).click();
  await expect(spare).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => /^[+?~]/.test(localStorage.getItem("singdeck.remembered-connection") ?? ""))).toBe(false);
});

test("retries an endpoint kept in memory when profile writes are unavailable", async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const key = "singdeck.profiles.v1";
    const profiles = [{ id: "local", name: "Local", endpoint: location.origin, mode: "native" }];
    localStorage.setItem(key, JSON.stringify(profiles));
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("Quota exceeded", "QuotaExceededError");
      setItem.call(this, name, value);
    };
  });
  const endpoint = `${baseURL}/new-api`;
  let requests = 0;
  await page.route(`${endpoint}/daemon.StartedService/GetVersion`, (route) => {
    requests++;
    return route.fulfill({ status: 403 });
  });
  await page.goto("/");
  await page.getByLabel("API endpoint").fill(endpoint);
  const connect = page.getByRole("button", { name: "Connect", exact: true });
  await connect.click();
  await expect(page.getByText(/Settings are kept only until this page closes/)).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Connection failed" })).toBeVisible();
  await connect.click();
  await expect.poll(() => requests).toBe(2);
  await expect(page.getByLabel("API endpoint")).toHaveValue(endpoint);
});

test("serializes roster edits across tabs with an incomplete remembered reservation", async ({ page, isMobile }) => {
  test.skip(isMobile, "The desktop Chromium case covers the same storage and lock behavior.");
  const marker = "singdeck.remembered-connection";
  await page.goto("/#/instances");
  await addInstance(page, "Alpha", alphaEndpoint);
  await addInstance(page, "Beta", betaEndpoint);
  await page.evaluate((key) => localStorage.setItem(key, "?fixture-incomplete"), marker);

  const peer = await page.context().newPage();
  await peer.goto("/#/instances");
  await chooseAction(peer, "Alpha", "Remove instance");
  for (const tab of [page, peer]) {
    await tab.evaluate(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (delay) => timeout(delay === 3_000 ? 60_000 : delay);
    });
  }
  const removal = peer.getByRole("dialog", { name: "Remove instance" });
  const held = await page.evaluateHandle((key) => new Promise<() => void>((acquired) => {
    void navigator.locks.request(key, () => new Promise<void>((release) => acquired(release)));
  }), marker);
  const queued = () => page.evaluate(async (key) => {
    const { pending } = await navigator.locks.query();
    return pending?.filter((lock) => lock.name === key).length ?? 0;
  }, marker);
  try {
    await removal.getByRole("button", { name: "Remove instance" }).click();
    await expect.poll(queued).toBe(1);
    await chooseAction(page, "Beta", "Add favorite");
    await expect.poll(queued).toBe(2);
  } finally {
    await held.evaluate((release) => release());
    await held.dispose();
  }
  await expect(removal).toBeHidden();
  await expect(page.getByRole("img", { name: "Favorite" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toHaveCount(0);
  await peer.close();
});

test("global Forget revokes the selection current when its lock is acquired", async ({ page, context, baseURL, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const endpoint = `${baseURL}/instance-fixture/alpha`;
  const older = "+fixture-older-selection";
  await useInstanceFixture(page);
  await seedFixtureProfiles(page, [{ id: "alpha", name: "Alpha", endpoint }]);
  await page.evaluate(([key, older]) => localStorage.setItem(key, older), [rememberedKey, older] as const);
  await page.reload();
  const forget = page.getByRole("button", { name: "Forget saved connection", exact: true });
  await expect(forget).toBeVisible();

  const peer = await context.newPage();
  await useInstanceFixture(peer);
  await peer.goto("/");
  await expect(connectButton(peer)).toBeEnabled();
  await peer.getByRole("switch", { name: "Remember this device" }).check();
  await connectButton(peer).click();
  await expect(connectedStatus(peer)).toBeVisible();
  await expect.poll(() => confirmedSelection(peer)).not.toBeNull();
  const replacement = (await confirmedSelection(peer))!;
  expect(replacement).not.toBe(older);

  // Stage the replacement pointer while holding the same lock as the app uses for Forget.
  const held = await peer.evaluateHandle(([key, older, replacement]) => new Promise<() => void>((acquired) => {
    void navigator.locks.request(key, () => new Promise<void>((release) => {
      localStorage.setItem(key, older);
      acquired(() => {
        localStorage.setItem(key, replacement);
        release();
      });
    }));
  }), [rememberedKey, older, replacement] as const);
  try {
    await forget.click();
    await expect.poll(() => page.evaluate(async (key) => (await navigator.locks.query()).pending?.some((lock) => lock.name === key), rememberedKey)).toBe(true);
  } finally {
    await held.evaluate((release) => release());
    await held.dispose();
  }
  await expect(connectButton(page)).toBeEnabled();
  await expect.poll(() => confirmedSelection(page)).toBeNull();
  await page.reload();
  await expect(connectButton(page)).toBeEnabled();
  await expect.poll(() => tokenLength(page)).toBe(0);
  expect(await fixtureRequests(page)).toEqual([]);
  await peer.close();
});

test("an endpoint changed away and back invalidates an in-flight Remember reservation", async ({ page, context, baseURL, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const endpoint = `${baseURL}/instance-fixture/alpha`;
  await useInstanceFixture(page);
  await page.addInitScript(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = async (...args) => {
      document.documentElement.dataset.fixtureEncrypting = "true";
      await new Promise<void>((release) => document.addEventListener("fixture-finish-encrypting", () => release(), { once: true }));
      return encrypt(...args);
    };
  });
  await seedFixtureProfiles(page, [{ id: "alpha", name: "Alpha", endpoint }]);
  const remember = page.getByRole("switch", { name: "Remember this device" });
  await remember.check();
  await connectButton(page).click();
  await expect(connectedStatus(page)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-fixture-encrypting", "true");
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key)?.[0], rememberedKey)).toMatch(/[?~]/);

  const peer = await context.newPage();
  await useInstanceFixture(peer);
  await peer.goto("/#/instances");
  // Ignore the pending auto-restore and use the instance manager once entry is available.
  await expect(peer.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await editInstanceEndpoint(peer, "Alpha", `${baseURL}/instance-fixture/beta`);
  await editInstanceEndpoint(peer, "Alpha", endpoint);
  await page.evaluate(() => document.dispatchEvent(new Event("fixture-finish-encrypting")));
  await expect(page.getByText("Saving this connection…")).toHaveCount(0);
  expect(await confirmedSelection(page)).toBeNull();

  await page.reload();
  await expect(connectButton(page)).toBeEnabled();
  expect(await fixtureRequests(page)).toEqual([]);
  await expect(page.getByLabel("API endpoint", { exact: true })).toHaveValue(endpoint);
  await remember.check();
  await connectButton(page).click();
  await expect(connectedStatus(page)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-fixture-encrypting", "true");
  await page.evaluate(() => document.dispatchEvent(new Event("fixture-finish-encrypting")));
  await expect.poll(() => confirmedSelection(page)).not.toBeNull();
  await peer.close();
});

for (const action of ["Connect", "Test connection"]) {
  test(`refreshes a stale form and discards its private draft before ${action}`, async ({ page, context, baseURL, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
    const endpoint = `${baseURL}/instance-fixture/alpha`;
    const updatedEndpoint = `${baseURL}/instance-fixture/beta`;
    await useInstanceFixture(page);
    await seedFixtureProfiles(page, [{ id: "alpha", name: "Alpha", endpoint }]);
    const endpointInput = page.getByLabel("API endpoint", { exact: true });
    await expect(endpointInput).toHaveValue(endpoint);
    await page.getByLabel("Bearer token", { exact: true }).fill("private draft fixture text");
    const remember = page.getByRole("switch", { name: "Remember this device" });
    await remember.check();

    const peer = await context.newPage();
    await peer.goto("/#/instances");
    await editInstanceEndpoint(peer, "Alpha", updatedEndpoint);
    if (await endpointInput.inputValue() === endpoint)
      await page.getByRole("button", { name: action, exact: true }).click();
    await expect(endpointInput).toHaveValue(updatedEndpoint);
    await expect.poll(() => tokenLength(page)).toBe(0);
    await expect(remember).not.toBeChecked();
    await expect(connectButton(page)).toBeEnabled();
    expect(await fixtureRequests(page)).toEqual([]);
    await connectButton(page).click();
    await expect(connectedStatus(page)).toBeVisible();
    expect([...new Set((await fixtureRequests(page)).filter((path) => path.endsWith("/GetVersion")))]).toEqual([
      `/instance-fixture/beta${rpcPrefix}GetVersion`,
    ]);
    await peer.close();
  });
}

test("Retry after remembered startup rejects a changed binding without sending the old request", async ({ page, context, baseURL, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const endpoint = `${baseURL}/instance-fixture/alpha`;
  const updatedEndpoint = `${baseURL}/instance-fixture/beta`;
  await useInstanceFixture(page);
  await seedFixtureProfiles(page, [{ id: "alpha", name: "Alpha", endpoint }]);
  const peer = await context.newPage();
  await peer.goto("/#/instances");
  await expect(peer.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();

  await page.getByRole("switch", { name: "Remember this device" }).check();
  await connectButton(page).click();
  await expect(connectedStatus(page)).toBeVisible();
  await expect.poll(() => confirmedSelection(page)).not.toBeNull();
  await page.reload();
  await expect(connectedStatus(page)).toBeVisible();

  await page.evaluate(() => document.dispatchEvent(new Event("fixture-instance-status-denied")));
  await expect(page.getByText("Connection failed", { exact: true }).first()).toBeVisible();
  await editInstanceEndpoint(peer, "Alpha", updatedEndpoint);
  const metadataRequests = async () => (await fixtureRequests(page)).filter((path) => path.endsWith("/GetVersion"));
  const beforeRetry = await metadataRequests();
  expect(beforeRetry).toContain(`/instance-fixture/alpha${rpcPrefix}GetVersion`);

  await page.getByRole("button", { name: "Current connection", exact: true }).click();
  await page.getByRole("menuitem", { name: "Retry", exact: true }).click();
  await expect(page.getByLabel("API endpoint", { exact: true })).toHaveValue(updatedEndpoint);
  await expect.poll(() => tokenLength(page)).toBe(0);
  await expect(connectButton(page)).toBeEnabled();
  expect(await metadataRequests()).toEqual(beforeRetry);
  await peer.close();
});

test("unrelated roster edits preserve the temporary connection without saving its endpoint", async ({ page, baseURL, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const canonical = `${baseURL}/instance-fixture/canonical`;
  const temporary = `${baseURL}/instance-fixture/temporary`;
  const updated = `${baseURL}/instance-fixture/updated`;
  await useInstanceFixture(page);
  await seedFixtureProfiles(page, [
    { id: "alpha", name: "Alpha", endpoint: canonical },
    { id: "beta", name: "Beta", endpoint: `${baseURL}/instance-fixture/spare` },
  ]);
  const allowWrites = await page.evaluateHandle((key) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return setItem.call(this, name, value);
    };
    return () => { Storage.prototype.setItem = setItem; };
  }, profileKey);
  try {
    await page.getByLabel("API endpoint", { exact: true }).fill(temporary);
    await connectButton(page).click();
    await expect(connectedStatus(page)).toBeVisible();
  } finally {
    await allowWrites.evaluate((allow) => allow());
    await allowWrites.dispose();
  }
  const statusRequests = () => fixtureRequests(page).then((paths) => paths.filter((path) => path.endsWith("/SubscribeStatus")));
  const expectedStatusRequests = [`/instance-fixture/temporary${rpcPrefix}SubscribeStatus`];
  await expect.poll(statusRequests).toEqual(expectedStatusRequests);
  await page.getByRole("button", { name: "Current connection", exact: true }).click();
  await page.getByRole("menuitem", { name: "Manage instances", exact: true }).click();
  await chooseAction(page, "Beta", "Add favorite");
  await expect(page.getByRole("img", { name: "Favorite" })).toBeVisible();
  await expect(connectedStatus(page)).toBeVisible();
  await expect.poll(statusRequests).toEqual(expectedStatusRequests);
  expect(await page.evaluate((key) => {
    const profiles = JSON.parse(localStorage.getItem(key) ?? "[]") as Array<{ id: string; endpoint: string }>;
    return profiles.find(({ id }) => id === "alpha")?.endpoint;
  }, profileKey)).toBe(canonical);

  await editInstanceEndpoint(page, "Alpha", updated);
  await expect(connectedStatus(page)).toHaveCount(0);
  await page.getByRole("link", { name: "Back to connection", exact: true }).click();
  await expect(page.getByLabel("API endpoint", { exact: true })).toHaveValue(updated);
  await expect.poll(() => tokenLength(page)).toBe(0);
  expect(await statusRequests()).toEqual(expectedStatusRequests);
});

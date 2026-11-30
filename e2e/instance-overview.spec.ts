import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test, type Page } from "@playwright/test";
import {
  ConnectionEventsSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedAtSchema,
  StatusSchema,
  VersionSchema,
} from "../src/proto/daemon/started_service_pb";

const profiles = {
  active: { name: "Active", origin: "http://127.0.0.1:4193" },
  shared: { name: "Shared", origin: "http://127.0.0.1:4193" },
  alternate: { name: "Alternate", origin: "http://127.0.0.1:4193" },
  alpha: { name: "Alpha", origin: "http://127.0.0.1:4194" },
  beta: { name: "Beta", origin: "http://127.0.0.1:4195" },
  third: { name: "Third", origin: "http://127.0.0.1:4196" },
} as const;
type Profile = keyof typeof profiles;
type FixtureEvent = { kind: "request" | "cancel" | "reply"; profile: string; method: string; matched: boolean };
type FixtureCommand = { action: "hold" | "release" | "hold-version" | "release-version" | "incompatible" | "deny-status"; profile: Profile };

const rpcPrefix = "/daemon.StartedService/";
const fixturePrefix = "/overview-fixture/";
const databaseName = "singdeck.remembered-connection";
const syntheticToken = (profile: Profile) => `fixture-overview-${profile}`;
const endpoint = (profile: Profile) => `${profiles[profile].origin}${fixturePrefix}${profile}`;

test.use({ trace: "off" });
test.describe.configure({ timeout: 60_000 });
test.beforeEach(async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  await installFixture(page);
});

function frame(data: Uint8Array = new Uint8Array(), flag = 0) {
  const result = new Uint8Array(data.length + 5);
  const header = new DataView(result.buffer);
  header.setUint8(0, flag);
  header.setUint32(1, data.length);
  result.set(data, 5);
  return Array.from(result);
}

async function installFixture(page: Page) {
  const frames = {
    GetVersion: frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 4 }))),
    GetStartedAt: frame(toBinary(StartedAtSchema, create(StartedAtSchema, { startedAt: 1n }))),
    SubscribeStatus: frame(toBinary(StatusSchema, create(StatusSchema, { memory: 1_024_000n, goroutines: 5 }))),
    SubscribeServiceStatus: frame(toBinary(ServiceStatusSchema, create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED }))),
    SubscribeConnections: frame(toBinary(ConnectionEventsSchema, create(ConnectionEventsSchema, { reset: true }))),
  };
  const trailer = (status: number) => frame(new TextEncoder().encode(`grpc-status: ${status}\r\n`), 128);
  await page.addInitScript(({ rpc, prefix, bindings, frames, empty, allowed, denied, permissionDenied, incompatible, laterStatus }) => {
    const observed: FixtureEvent[] = [];
    const heldProfiles = new Set<string>();
    const releases = new Map<string, () => void>();
    const heldVersions = new Set<string>();
    const versionReleases = new Map<string, () => void>();
    const incompatibleProfiles = new Set<string>();
    const statusRejections = new Map<string, () => void>();
    document.addEventListener("overview-fixture-events", () => {
      document.dispatchEvent(new CustomEvent("overview-fixture-observed", { detail: [...observed] }));
    });
    document.addEventListener("overview-fixture-command", (event) => {
      const { action, profile } = (event as CustomEvent<FixtureCommand>).detail;
      if (action === "hold") heldProfiles.add(profile);
      else if (action === "hold-version") heldVersions.add(profile);
      else if (action === "release-version") {
        heldVersions.delete(profile);
        versionReleases.get(profile)?.();
      } else if (action === "incompatible") incompatibleProfiles.add(profile);
      else if (action === "deny-status") statusRejections.get(profile)?.();
      else {
        heldProfiles.delete(profile);
        releases.get(profile)?.();
      }
    });
    const fetchActual = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? input.toString(), location.href);
      if (!url.pathname.includes(rpc)) return fetchActual(input, init);
      const [profile, method] = url.pathname.slice(prefix.length).split(rpc);
      const binding = bindings.find((entry) => entry.profile === profile);
      if (!url.pathname.startsWith(prefix) || url.origin !== binding?.origin) {
        observed.push({ kind: "request", profile: "unexpected", method: "unexpected", matched: false });
        throw new TypeError("Unexpected RPC endpoint in overview fixture");
      }
      const matched = new Headers(init?.headers ?? request?.headers).get("authorization") === `Bearer ${binding.token}`;
      observed.push({ kind: "request", profile, method, matched });
      const signal = init?.signal ?? request?.signal;
      signal?.throwIfAborted();
      if (method === "GetVersion" && heldVersions.has(profile)) {
        const abort = () => observed.push({ kind: "cancel", profile, method, matched });
        signal?.addEventListener("abort", abort, { once: true });
        // Deliver a late version reply even if the caller has already aborted.
        await new Promise<void>((resolve) => versionReleases.set(profile, resolve));
        versionReleases.delete(profile);
        signal?.removeEventListener("abort", abort);
        observed.push({ kind: "reply", profile, method, matched });
      }
      const headers = { "content-type": "application/grpc-web+proto" };
      const bytes = Uint8Array.from(method === "GetVersion" && incompatibleProfiles.has(profile)
        ? incompatible
        : frames[method as keyof typeof frames] ?? empty);
      let stop = () => {};
      let stopped = false;
      const close = () => {
        if (stopped) return;
        stopped = true;
        if (method.startsWith("Subscribe")) observed.push({ kind: "cancel", profile, method, matched });
        stop();
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (!matched) {
            controller.enqueue(Uint8Array.from(denied));
            controller.close();
            return;
          }
          if (!method.startsWith("Subscribe")) {
            controller.enqueue(bytes);
            controller.enqueue(Uint8Array.from(allowed));
            controller.close();
            return;
          }
          const sendStatus = () => {
            if (stopped) return;
            releases.delete(profile);
            controller.enqueue(bytes);
            controller.enqueue(Uint8Array.from(laterStatus));
          };
          let timer: ReturnType<typeof setInterval> | undefined;
          const abort = () => {
            close();
            controller.error(signal?.reason);
          };
          stop = () => {
            releases.delete(profile);
            clearInterval(timer);
            if (method === "SubscribeStatus") statusRejections.delete(profile);
            signal?.removeEventListener("abort", abort);
          };
          signal?.addEventListener("abort", abort, { once: true });
          if (method !== "SubscribeStatus") controller.enqueue(bytes);
          else if (profile === "active") {
            controller.enqueue(bytes);
            timer = setInterval(() => controller.enqueue(bytes), 200);
            statusRejections.set(profile, () => {
              stopped = true;
              stop();
              observed.push({ kind: "reply", profile, method, matched });
              controller.enqueue(Uint8Array.from(permissionDenied));
              controller.close();
            });
          } else if (heldProfiles.has(profile)) releases.set(profile, sendStatus);
          else sendStatus();
        },
        cancel: close,
      });
      return new Response(body, { headers });
    };
  }, {
    rpc: rpcPrefix,
    prefix: fixturePrefix,
    bindings: (Object.keys(profiles) as Profile[]).map((profile) => ({ profile, origin: profiles[profile].origin, token: syntheticToken(profile) })),
    frames,
    empty: frame(),
    allowed: trailer(0),
    denied: trailer(16),
    permissionDenied: trailer(7),
    incompatible: frame(toBinary(VersionSchema, create(VersionSchema, { version: "1.14.0", apiVersion: 3 }))),
    laterStatus: frame(toBinary(StatusSchema, create(StatusSchema, { memory: 900_000_000n, goroutines: 999 }))),
  });
}

function events(page: Page) {
  return page.evaluate(() => {
    let observed: FixtureEvent[] = [];
    document.addEventListener("overview-fixture-observed", (event) => {
      observed = (event as CustomEvent<FixtureEvent[]>).detail;
    }, { once: true });
    document.dispatchEvent(new Event("overview-fixture-events"));
    return observed;
  });
}

function fixtureCommand(page: Page, action: FixtureCommand["action"], profile: Profile) {
  return page.evaluate((detail) => {
    document.dispatchEvent(new CustomEvent("overview-fixture-command", { detail }));
  }, { action, profile });
}

function connected(page: Page) {
  return page.getByRole("status").filter({ hasText: /^Connected$/ });
}

async function openInstances(page: Page, active = true) {
  if (active) {
    await page.getByRole("button", { name: "Current connection" }).click();
    await page.getByRole("menuitem", { name: "Manage instances", exact: true }).click();
  } else await page.getByRole("link", { name: "Manage instances", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Instances", exact: true })).toBeVisible();
}

async function enrollProfiles(page: Page, inactive: Profile[]) {
  const ordered = [...inactive, "active"] as const;
  await page.goto("/");
  await page.evaluate((entries) => localStorage.setItem("singdeck.profiles.v1", JSON.stringify(entries)),
    ordered.map((id) => ({ id, name: profiles[id].name, endpoint: endpoint(id), mode: "native" })));
  await page.reload();
  await openInstances(page, false);
  const optIn = "Enable per-instance credentials";
  await page.getByRole("button", { name: optIn, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: optIn, exact: true });
  await dialog.getByRole("button", { name: "Enable and migrate", exact: true }).click();
  await expect(dialog).toBeHidden();
  for (const profile of ordered) {
    const { name } = profiles[profile];
    await page.getByRole("listitem").filter({
      has: page.getByRole("button", { name: `Manage ${name}`, exact: true }),
    }).getByRole("button", { name: "Use instance", exact: true }).click();
    await expect(page.getByText(`Selected instance ${name}`, { exact: true })).toBeVisible();
    await page.getByLabel("Bearer token", { exact: true }).fill(syntheticToken(profile));
    await page.getByRole("switch", { name: "Remember this device" }).check();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(connected(page)).toBeVisible();
    await expect(page.getByText("Saving this connection…", { exact: true })).toBeHidden();
    await openInstances(page);
    await page.getByRole("button", { name: `Manage ${name}`, exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Forget saved credential", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
}

function sampleControls(page: Page) {
  const region = page.getByRole("region", { name: "Instance overview" });
  return {
    region,
    select: (profile: Profile) => region.getByRole("checkbox", { name: `Select ${profiles[profile].name} for sampling`, exact: true }),
    start: region.getByRole("button", { name: "Sample selected instances", exact: true }),
    cancel: region.getByRole("button", { name: "Cancel sampling", exact: true }),
  };
}

function independentCalls(observed: FixtureEvent[], start: number) {
  return observed.slice(start).filter(({ profile }) => profile !== "active");
}

function expectedSample(profile: Profile): FixtureEvent[] {
  return [
    { kind: "request", profile, method: "GetVersion", matched: true },
    { kind: "request", profile, method: "SubscribeStatus", matched: true },
    { kind: "cancel", profile, method: "SubscribeStatus", matched: true },
  ];
}

async function credentialState(page: Page) {
  return page.evaluate(async (databaseName) => {
    const credentials = await new Promise<{ records?: { profileId: string }[] } | undefined>((resolve, reject) => {
      const open = indexedDB.open(databaseName);
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onerror = () => reject(new Error("Fixture credential store unavailable"));
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction("profile-credentials", "readonly");
        const read = transaction.objectStore("profile-credentials").get("contents");
        transaction.oncomplete = () => { db.close(); resolve(read.result); };
        transaction.onabort = () => { db.close(); reject(new Error("Fixture credential read aborted")); };
      };
    });
    const data = new TextEncoder().encode(JSON.stringify([credentials, { ...localStorage }, { ...sessionStorage }]));
    return {
      fingerprint: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data))).join(","),
      profiles: credentials?.records?.map(({ profileId }) => profileId) ?? [],
    };
  }, databaseName);
}

test("samples at most two saved inactive instances serially and defers the active origin", async ({ page }) => {
  await enrollProfiles(page, ["alpha", "beta", "shared", "third"]);
  const { region, select, start, cancel } = sampleControls(page);
  await expect(region).toBeVisible();
  await expect(region.getByRole("heading", { name: "Active instance", exact: true })).toBeVisible();
  await expect(region.getByText("Reachable", { exact: true })).toBeVisible();
  await expect(connected(page)).toBeVisible();
  const baseline = await events(page);
  const before = baseline.length;
  const storage = await credentialState(page);
  await expect(start).toBeDisabled();
  await fixtureCommand(page, "hold", "alpha");
  await select("alpha").check();
  await select("beta").check();
  await expect(select("third")).toBeDisabled();
  await expect.poll(async () => independentCalls(await events(page), before)).toEqual([]);
  await start.click();
  await expect(cancel).toBeEnabled();
  await expect.poll(async () => independentCalls(await events(page), before))
    .toEqual(expectedSample("alpha").slice(0, 2));
  await fixtureCommand(page, "release", "alpha");
  await expect.poll(async () => independentCalls(await events(page), before))
    .toEqual([...expectedSample("alpha"), ...expectedSample("beta")]);
  await expect(region.getByText("Sampled", { exact: true })).toHaveCount(2);
  for (const profile of ["alpha", "beta"] as const) {
    const row = region.getByRole("listitem").filter({
      has: page.getByRole("checkbox", { name: `Select ${profiles[profile].name} for sampling`, exact: true }),
    });
    const metric = (label: string) => row.getByText(label, { exact: true }).locator("..").locator("dd");
    await expect(metric("Goroutines")).toHaveText("5");
    await expect(metric("Service lifecycle")).toHaveText("—");
    await expect(metric("Warnings")).toHaveText("—");
    await expect(metric("Download rate")).toHaveText("—");
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await select("alpha").uncheck();
  await select("beta").uncheck();
  await select("shared").check();
  await start.click();
  await expect(region.getByText("Sampling deferred", { exact: true })).toBeVisible();
  await select("shared").uncheck();
  await fixtureCommand(page, "incompatible", "third");
  await select("third").check();
  await start.click();
  await expect(region.getByText("Unsupported", { exact: true })).toBeVisible();
  expect(independentCalls(await events(page), before)).toEqual([
    ...expectedSample("alpha"), ...expectedSample("beta"), expectedSample("third")[0],
  ]);
  const activeAuthority = ({ profile, method }: FixtureEvent) => profile === "active" &&
    (method === "GetVersion" || method === "SubscribeStatus");
  expect((await events(page)).filter(activeAuthority)).toEqual(baseline.filter(activeAuthority));
  await expect(connected(page)).toBeVisible();
  expect(await credentialState(page)).toEqual(storage);
  expect(await page.evaluate((markers) => {
    const publicView = `${location.href}\n${document.body.innerText}`;
    return markers.some((marker) => publicView.includes(marker));
  }, (Object.keys(profiles) as Profile[]).map(syntheticToken))).toBe(false);
});

test("cancels held samples on cancel, route exit, and exact credential revocation", async ({ page, context }) => {
  await enrollProfiles(page, ["alpha"]);
  const peer = await context.newPage();
  try {
    const viewport = page.viewportSize();
    if (viewport) await peer.setViewportSize(viewport);
    await installFixture(peer);
    await peer.goto("/#/instances");
    await expect(peer.getByRole("heading", { name: "Instances", exact: true })).toBeVisible();
    await peer.getByRole("button", { name: "Manage Alpha", exact: true }).click();
    const forget = peer.getByRole("menuitem", { name: "Forget saved credential", exact: true });
    await expect(forget).toBeVisible();
    await page.bringToFront();

    const { region, select, start, cancel } = sampleControls(page);
    const startHeldSample = async () => {
      const before = (await events(page)).length;
      await fixtureCommand(page, "hold", "alpha");
      await select("alpha").check();
      await start.click();
      await expect.poll(async () => independentCalls(await events(page), before))
        .toEqual(expectedSample("alpha").slice(0, 2));
      return before;
    };
    const expectCanceled = async (before: number) => {
      await expect.poll(async () => independentCalls(await events(page), before))
        .toEqual(expectedSample("alpha"));
      await fixtureCommand(page, "release", "alpha");
      await expect(region.getByText("Sampled", { exact: true })).toHaveCount(0);
      await expect(connected(page)).toBeVisible();
    };

    let before = await startHeldSample();
    await cancel.click();
    await expectCanceled(before);
    await expect(start).toBeFocused();

    before = (await events(page)).length;
    const version = expectedSample("alpha")[0];
    const routed = [version, { ...version, kind: "cancel" }];
    await fixtureCommand(page, "hold-version", "alpha");
    await select("alpha").check();
    await start.click();
    await expect.poll(async () => independentCalls(await events(page), before)).toEqual([version]);
    await page.evaluate(() => { location.hash = "/"; });
    await expect(region).toHaveCount(0);
    await expect.poll(async () => independentCalls(await events(page), before)).toEqual(routed);
    await fixtureCommand(page, "release-version", "alpha");
    const late = [...routed, { ...version, kind: "reply" }];
    await expect.poll(async () => independentCalls(await events(page), before)).toEqual(late);
    await openInstances(page);
    await expect(region.getByText("Sampled", { exact: true })).toHaveCount(0);
    expect(independentCalls(await events(page), before)).toEqual(late);

    before = await startHeldSample();
    await expect(cancel).toBeEnabled();
    expect(await page.evaluate(() => {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) document.documentElement.dataset.overviewObserverHidden = "true";
      });
      return document.visibilityState;
    })).toBe("visible");
    expect((await credentialState(peer)).profiles).toContain("alpha");
    expect(independentCalls(await events(page), before)).toEqual(expectedSample("alpha").slice(0, 2));
    // Use the prepared peer action without bringing that tab to the foreground.
    await forget.evaluate((menuItem: HTMLElement) => menuItem.click());
    await expect.poll(async () => (await credentialState(peer)).profiles.includes("alpha")).toBe(false);
    await expectCanceled(before);
    await expect(page.locator("html")).not.toHaveAttribute("data-overview-observer-hidden", "true");
    await expect(select("alpha")).toHaveCount(0);
    await expect(start).toHaveCount(0);
  } finally {
    await peer.close();
  }
});

test("keeps the active origin reserved after a terminal Status-only denial", async ({ page }) => {
  await enrollProfiles(page, ["shared", "alternate"]);
  const { region, select, start } = sampleControls(page);
  const preservedStreams = (fixtureEvents: FixtureEvent[]) => fixtureEvents.filter(({ profile, method }) =>
    profile === "active" && (method === "SubscribeServiceStatus" || method === "SubscribeLog"));
  await expect.poll(async () => preservedStreams(await events(page))).toEqual(expect.arrayContaining([
    { kind: "request", profile: "active", method: "SubscribeServiceStatus", matched: true },
    { kind: "request", profile: "active", method: "SubscribeLog", matched: true },
  ]));
  const baseline = await events(page);
  expect(preservedStreams(baseline)).toHaveLength(2);
  await fixtureCommand(page, "deny-status", "active");
  const error = page.getByRole("alert").filter({ hasText: "Connection failed" });
  await expect(error).toContainText("This instance denied access. Check its access policy.");
  await expect.poll(async () => (await events(page)).at(-1)).toEqual({
    kind: "reply", profile: "active", method: "SubscribeStatus", matched: true,
  });
  const afterDenial = await events(page);
  const storage = await credentialState(page);

  await select("shared").check();
  await select("alternate").check();
  await start.click();
  await expect(region.getByText("Sampling deferred", { exact: true })).toHaveCount(2);
  await expect(region.getByText("Shares the active API origin.", { exact: true })).toHaveCount(2);
  await expect(select("active")).toHaveCount(0);
  expect(await events(page)).toEqual(afterDenial);
  expect(preservedStreams(afterDenial)).toEqual(preservedStreams(baseline));
  expect(await credentialState(page)).toEqual(storage);
});

test("refuses further fetches after the document is hidden before visibilitychange", async ({ page }) => {
  await enrollProfiles(page, ["alpha"]);
  const { region, select, start, cancel } = sampleControls(page);
  const before = (await events(page)).length;
  const version = expectedSample("alpha")[0];
  await fixtureCommand(page, "hold-version", "alpha");
  await select("alpha").check();
  await start.click();
  await expect(cancel).toBeEnabled();
  await expect.poll(async () => independentCalls(await events(page), before)).toEqual([version]);
  // Hold the visibility event until after the admission check can observe the live property.
  const wasVisible = await page.evaluate((detail: FixtureCommand) => {
    const wasVisible = !document.hidden;
    document.addEventListener("visibilitychange", () => {
      document.documentElement.dataset.overviewVisibilityObserved = "true";
    }, { once: true });
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new CustomEvent("overview-fixture-command", { detail }));
    return wasVisible;
  }, { action: "release-version", profile: "alpha" } satisfies FixtureCommand);
  expect(wasVisible).toBe(true);
  await expect(page).toHaveURL(/#\/instances$/);
  await expect.poll(async () => independentCalls(await events(page), before)).toEqual([
    version, { ...version, kind: "reply" },
  ]);
  await expect(cancel).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute("data-overview-visibility-observed", "true");
  await expect(region.getByText("Sampled", { exact: true })).toHaveCount(0);
  expect(independentCalls(await events(page), before)).toEqual([version, { ...version, kind: "reply" }]);
});

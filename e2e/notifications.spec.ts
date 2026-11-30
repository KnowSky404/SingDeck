import { expect, test } from "@playwright/test";

for (const focusTarget of ["read action", "source filter"] as const) {
  test(`native notification cancellation preserves keyboard focus from the ${focusTarget}`, async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
    await page.clock.install();
    await page.goto("/");
    await page.getByRole("button", { name: "Explore demo", exact: true }).click();
    const bell = page.getByRole("link", { name: "Notifications (1 unread)", exact: true });
    await expect(bell).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000));
    await bell.press("Enter");
    await expect(page).toHaveURL(/#\/notifications$/);
    await page.clock.runFor(600);

    const native = page.getByRole("listitem").filter({
      has: page.getByRole("heading", { name: "Demo core notification", exact: true }),
    });
    const markRead = native.getByRole("button", { name: "Mark as read", exact: true });
    const markUnread = native.getByRole("button", { name: "Mark as unread", exact: true });
    const dismiss = native.getByRole("button", { name: "Dismiss", exact: true });
    const source = page.getByRole("combobox", { name: "Notification source", exact: true });
    const canceled = native.getByText("Canceled by core", { exact: true });
    await expect(markRead).toBeVisible();
    if (focusTarget === "read action") {
      await markRead.press("Enter");
      await expect(markUnread).toBeFocused();
    } else {
      await source.focus();
      await expect(source).toBeFocused();
    }
    await expect(canceled).toHaveCount(0);

    await page.clock.runFor(650);
    await expect(canceled).toBeVisible();
    await expect(markRead).toHaveCount(0);
    await expect(markUnread).toHaveCount(0);
    await page.clock.runFor(50);
    await expect(focusTarget === "read action" ? dismiss : source).toBeFocused();
  });
}

test("keyboard dismissal preserves focus in notification history", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const first = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Demo core notification", exact: true }),
  });
  const second = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "The core reported configuration deprecations.", exact: true }),
  });
  const firstDismiss = first.getByRole("button", { name: "Dismiss", exact: true });
  const secondDismiss = second.getByRole("button", { name: "Dismiss", exact: true });
  const source = page.getByRole("combobox", { name: "Notification source", exact: true });
  async function openHistory() {
    await page.goto("/");
    await page.getByRole("button", { name: "Explore demo", exact: true }).click();
    await page.getByRole("link", { name: /^Notifications\b/ }).click();
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
  }

  await openHistory();
  await firstDismiss.press("Enter");
  await expect(first).toHaveCount(0);
  await expect(secondDismiss).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(second).toHaveCount(0);
  await expect(page.getByText("No matching notifications", { exact: true })).toBeVisible();
  await expect(page.getByText("Notification history", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(source).toBeFocused();

  await page.reload();
  await openHistory();
  await source.focus();
  await firstDismiss.evaluate((button: HTMLButtonElement) => button.click());
  await expect(first).toHaveCount(0);
  await expect(source).toBeFocused();
  expect(errors).toEqual([]);
});

test("notification center isolates native messages, filters history, and requests desktop permission on demand", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "Notification", {
      value: class {
        static permission = "default";
        static async requestPermission() {
          document.documentElement.dataset.permissionRequested = "true";
          this.permission = "granted";
          return this.permission;
        }
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  const unread = page.getByRole("link", { name: "Notifications (1 unread)", exact: true });
  await unread.click();
  await expect(page).toHaveURL(/#\/notifications$/);
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeAttached();
  await expect(page.getByText("Native capture runs while this page is open. The core has no history replay.")).toBeVisible();
  await expect(page.getByText("Native notifications received during this visit.")).toBeVisible();

  const native = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Demo core notification" }) });
  await expect(native.getByText("Native Notification", { exact: true })).toBeVisible();
  await expect(native.getByText("Canceled by core", { exact: true })).toBeVisible();
  await expect(native.getByRole("link")).toHaveCount(0);
  const local = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "The core reported configuration deprecations." }) });
  await expect(local.getByRole("link", { name: "Open related page" })).toHaveAttribute("href", "#/configuration-health");
  await expect(local.getByText("SingDeck Local Notification")).toBeVisible();

  const markAll = page.getByRole("button", { name: "Mark all as read", exact: true });
  await markAll.press("Enter");
  await expect(page.getByRole("link", { name: "Notifications", exact: true })).toBeVisible();
  await expect(markAll).toBeDisabled();
  await expect(markAll).toBeFocused();
  await local.getByRole("button", { name: "Mark as unread", exact: true }).click();
  await expect(unread).toBeVisible();
  await page.getByRole("combobox", { name: "Notification source" }).click();
  await page.getByRole("option", { name: "SingDeck Local Notification", exact: true }).click();
  await expect(native).toHaveCount(0);
  await page.getByRole("combobox", { name: "Notification level" }).click();
  await page.getByRole("option", { name: "Warning", exact: true }).click();
  await expect(local).toBeVisible();
  await local.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(page.getByText("No matching notifications")).toBeVisible();

  await expect(page.locator("html")).not.toHaveAttribute("data-permission-requested");
  await page.getByRole("button", { name: "Enable desktop alerts", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-permission-requested", "true");
  await expect(page.getByRole("button", { name: "Disable desktop alerts", exact: true })).toBeVisible();
  expect(await page.locator("header.topbar").evaluate((bar) => bar.scrollWidth <= bar.clientWidth)).toBe(true);
  await page.evaluate(() => { location.hash = "/settings"; });
  await expect(page.getByRole("combobox", { name: "Change Clash Mode" })).toBeEnabled();
  await page.evaluate(() => { location.hash = "/runtime-monitor"; });
  const notificationStream = page.getByRole("row", { name: /^Notifications\b/ });
  await expect(notificationStream.getByText("Inactive", { exact: true })).toBeVisible();
  await expect(notificationStream.locator("time")).toHaveAttribute("datetime", /\d/);
  await expect(page.getByRole("row", { name: /^Connections\b/ }).getByText("Live", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("desktop alerts follow effective permission and require opt-in after revocation", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const sessionModule = "/src/api/session.ts";
  const original = `${sessionModule}?desktop-alert-test-original`;
  await page.route((url) => url.pathname === sessionModule && !url.searchParams.has("desktop-alert-test-original"),
    (route) => route.fulfill({
      contentType: "application/javascript",
      body: `
        import { InstanceSession as Original } from ${JSON.stringify(original)};
        const demoSessions = new Set();
        export class InstanceSession extends Original {
          constructor(...args) {
            super(...args);
            if (this.profile.mode === "mock") demoSessions.add(this);
          }
        }
        document.addEventListener("test-queue-desktop-notice", async ({ detail: button }) => {
          const demo = [...demoSessions].find((session) => session.getSnapshot().serviceActionsReady);
          if (!demo?.signal || demo.signal.aborted) return;
          await demo.runSTUN({}, demo.signal, () => {});
          if (!button) return;
          const published = demo.getSnapshot().notifications.some((notice) => notice.kind === "stunCompleted");
          document.documentElement.dataset.pendingDesktopNotice = String(!published);
          button.click();
        });
      `,
    }));
  await page.addInitScript(() => {
    let permission: NotificationPermission = "granted";
    let hidden = true;
    let resolvePrompt: ((permission: NotificationPermission) => void) | undefined;
    const status = Object.assign(new EventTarget(), { state: "granted" });
    const query = navigator.permissions.query.bind(navigator.permissions);
    Object.defineProperty(navigator.permissions, "query", {
      value: async (descriptor: PermissionDescriptor) =>
        descriptor.name === "notifications" ? status : query(descriptor),
    });
    Object.defineProperty(window, "Notification", {
      value: class {
        static get permission() {
          return permission;
        }
        static requestPermission() {
          const data = document.documentElement.dataset;
          data.desktopPermissionRequests = String(Number(data.desktopPermissionRequests ?? 0) + 1);
          return new Promise<NotificationPermission>((resolve) => { resolvePrompt = resolve; });
        }
        constructor() {
          const data = document.documentElement.dataset;
          data.desktopAlertDelivered = String(Number(data.desktopAlertDelivered ?? 0) + 1);
        }
      },
    });
    Object.defineProperty(document, "hidden", { get: () => hidden });
    document.addEventListener("test-desktop-visibility", (event) => {
      hidden = (event as CustomEvent<boolean>).detail;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    document.addEventListener("test-desktop-permission", (event) => {
      const changes = (event as CustomEvent<{ permission: NotificationPermission; via?: "change" | "focus" }>).detail;
      permission = changes.permission;
      if (changes.via === "change") status.dispatchEvent(new Event("change"));
      if (changes.via === "focus") window.dispatchEvent(new Event("focus"));
    });
    document.addEventListener("test-desktop-prompt-granted", () => {
      resolvePrompt?.("granted");
      resolvePrompt = undefined;
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  await page.getByRole("link", { name: /^Notifications\b/ }).click();
  await expect(page).toHaveURL(/#\/notifications$/);
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();

  const html = page.locator("html");
  const enable = page.getByRole("button", { name: "Enable desktop alerts", exact: true });
  const disable = page.getByRole("button", { name: "Disable desktop alerts", exact: true });
  const blocked = page.getByText("Desktop alerts are blocked in browser settings.", { exact: true });
  const existingNotice = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "The core reported configuration deprecations.", exact: true }),
  });
  const changePermission = (permission: NotificationPermission, via?: "change" | "focus") =>
    page.evaluate((detail) => {
      document.dispatchEvent(new CustomEvent("test-desktop-permission", { detail }));
    }, { permission, via });
  const changeVisibility = (hidden: boolean) => page.evaluate((detail) => {
    document.dispatchEvent(new CustomEvent("test-desktop-visibility", { detail }));
  }, hidden);
  const resolveGrant = () => page.evaluate(async () => {
    document.dispatchEvent(new Event("test-desktop-prompt-granted"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

  await expect(existingNotice).toBeVisible();
  await enable.click();
  await expect(disable).toBeVisible();
  await expect(html).not.toHaveAttribute("data-desktop-permission-requests");

  await changePermission("denied", "change");
  await expect(blocked).toBeVisible();
  await expect(disable).toHaveCount(0);
  await changePermission("granted", "focus");
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(disable).toBeVisible();
  await expect(html).not.toHaveAttribute("data-desktop-permission-requests");

  await disable.evaluate((button: HTMLButtonElement) => {
    document.dispatchEvent(new CustomEvent("test-desktop-permission", { detail: { permission: "default" } }));
    button.click();
  });
  await expect(enable).toBeEnabled();
  await expect(html).not.toHaveAttribute("data-desktop-permission-requests");
  await changePermission("granted", "focus");
  await enable.click();
  await expect(disable).toBeVisible();

  await changePermission("default", "change");
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(html).toHaveAttribute("data-desktop-permission-requests", "1");
  await resolveGrant();
  await expect(enable).toBeEnabled();

  await enable.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(html).toHaveAttribute("data-desktop-permission-requests", "2");
  await changePermission("denied", "change");
  await expect(blocked).toBeVisible();
  await changePermission("granted", "change");
  await expect(enable).toBeEnabled();
  await resolveGrant();
  await expect(disable).toHaveCount(0);
  await enable.click();
  await expect(disable).toBeVisible();
  await expect(html).toHaveAttribute("data-desktop-permission-requests", "2");
  await existingNotice.getByRole("button", { name: "Mark as read", exact: true }).click();
  await expect(existingNotice.getByRole("button", { name: "Mark as unread", exact: true })).toBeVisible();
  await expect(html).not.toHaveAttribute("data-desktop-alert-delivered");

  await disable.click();
  await enable.evaluate((button) => {
    // Opt in in the same microtask as the queued notice, before the session can publish it.
    document.dispatchEvent(new CustomEvent("test-queue-desktop-notice", { detail: button }));
  });
  await expect(html).toHaveAttribute("data-pending-desktop-notice", "true");
  await expect(disable).toBeVisible();
  const stunNotice = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "STUN test completed.", exact: true }),
  });
  await expect(stunNotice).toBeVisible();
  await expect(html).not.toHaveAttribute("data-desktop-alert-delivered");

  const queueNotice = () => page.evaluate(() => document.dispatchEvent(new CustomEvent("test-queue-desktop-notice")));
  const expectOccurrences = (count: number) => expect(stunNotice.getByText(`${count} occurrences`, { exact: true })).toBeVisible();
  await queueNotice();
  await expectOccurrences(2);
  await expect(html).toHaveAttribute("data-desktop-alert-delivered", "1");

  await changeVisibility(false);
  await changePermission("denied");
  await expect(disable).toBeVisible();
  await queueNotice();
  await expectOccurrences(3);
  await expect(blocked).toBeVisible();
  await expect(html).toHaveAttribute("data-desktop-alert-delivered", "1");

  await changePermission("granted");
  await changeVisibility(true);
  await expect(enable).toBeEnabled();
  await queueNotice();
  await expectOccurrences(4);
  await expect(html).toHaveAttribute("data-desktop-alert-delivered", "1");

  await changePermission("default", "change");
  await enable.click();
  await expect(html).toHaveAttribute("data-desktop-permission-requests", "3");
  await changePermission("granted", "change");
  await enable.click();
  await expect(disable).toBeVisible();
  await expect(html).toHaveAttribute("data-desktop-permission-requests", "3");
  await resolveGrant();
  await expect(disable).toBeVisible();
  await queueNotice();
  await expectOccurrences(5);
  await expect(html).toHaveAttribute("data-desktop-alert-delivered", "2");
  expect(errors).toEqual([]);
});

test("diagnostic notices open the related tool without running a test", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  const diagnostics = page.getByRole("link", { name: "Diagnostics", exact: true });
  const quality = page.getByRole("radio", { name: "Network quality", exact: true });
  const stun = page.getByRole("radio", { name: "STUN / NAT", exact: true });
  const run = page.getByRole("button", { name: "Run test", exact: true });
  const report = page.getByText(/^(Test progress|Test report)$/);
  const expectIdleStun = async () => {
    await expect(page).toHaveURL(/#\/diagnostics\/stun$/);
    await expect(stun).toBeChecked();
    await expect(diagnostics).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("textbox", { name: "STUN server", exact: true })).toHaveValue("");
    await expect(run).toBeEnabled();
    await expect(report).toHaveCount(0);
  };

  await diagnostics.click();
  await expect(page).toHaveURL(/#\/diagnostics$/);
  await expect(quality).toBeChecked();
  await page.getByRole("checkbox", { name: "Keep results for this page", exact: true }).check();
  await run.click();
  await expect(page.getByText("Test comparison", { exact: true })).toBeVisible();

  await page.evaluate(() => { location.hash = "/diagnostics/stun"; });
  await expectIdleStun();
  await run.click();
  await expect(page.getByText("203.0.113.24:42424", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(quality).toBeChecked();
  await expect(page.getByText("Test comparison", { exact: true })).toBeVisible();

  await page.getByRole("link", { name: /^Notifications\b/ }).click();
  const related = (name: string) => page.getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) })
    .getByRole("link", { name: "Open related page", exact: true });
  const qualityNotice = related("Network quality test completed.");
  const stunNotice = related("STUN test completed.");
  await expect(qualityNotice).toHaveAttribute("href", "#/diagnostics");
  await expect(stunNotice).toHaveAttribute("href", "#/diagnostics/stun");
  await stunNotice.click();
  await expectIdleStun();
  await page.goBack();
  await expect(stunNotice).toBeVisible();
  await page.goForward();
  await expectIdleStun();

  await page.goBack();
  await qualityNotice.click();
  await expect(page).toHaveURL(/#\/diagnostics$/);
  await expect(quality).toBeChecked();
  await expect(report).toHaveCount(0);
  await expect(page.getByText("Test comparison", { exact: true })).toHaveCount(0);
});

import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("analytics separates core and observed traffic, changes the window, and exports the chosen dimension", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.clock.install();
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  await expect(page.getByText("Mock mode", { exact: true })).toBeVisible();
  if (isMobile) await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("link", { name: "Traffic analytics", exact: true }).click();
  await expect(page).toHaveURL(/#\/traffic$/);
  await expect(page).toHaveTitle("SingDeck · Network workspace");
  if (isMobile) {
    const nav = page.getByRole("navigation", { name: "Mobile navigation" });
    for (const width of [375, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const name of ["Outbounds", "Connections", "Diagnostics"]) {
        const text = nav.getByRole("link", { name, exact: true }).locator("span");
        expect(await text.evaluate((label) => label.scrollWidth <= label.clientWidth)).toBe(true);
      }
    }
    await page.setViewportSize({ width: 320, height: 740 });
  }
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Traffic analytics", exact: true })).toBeFocused();
  await expect(main.getByRole("heading", { name: "Core cumulative traffic" })).toBeVisible();
  await expect(main.getByRole("heading", { name: "Observed this session" })).toBeVisible();
  await expect(main.getByText("Partial observation window", { exact: true })).toBeVisible();

  await page.clock.runFor(3_300);
  await expect(main.getByRole("region", { name: "Core traffic rate" }).getByRole("application")).toBeVisible();
  const domains = main.getByRole("table", { name: "Observed traffic by Domain" });
  await expect(domains.getByRole("row").filter({ hasText: "api.github.com" })).toContainText("25%");
  const windowInput = main.getByRole("spinbutton", { name: "Window in seconds" });
  await expect(windowInput).toHaveAttribute("min", "1");
  await windowInput.fill("0");
  await expect(main.getByRole("button", { name: "Apply window" })).toBeDisabled();
  await windowInput.fill("301");
  await expect(main.getByRole("button", { name: "Apply window" })).toBeDisabled();
  await windowInput.fill("25");
  await windowInput.press("Enter");
  await expect(main.getByRole("heading", { name: "Observed in the last 25s" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(main.getByRole("region", { name: "Core traffic rate" }).getByRole("application")).toBeFocused();

  await main.getByRole("combobox", { name: "Group traffic by" }).click();
  await expect(page.getByRole("option")).toHaveCount(9);
  await page.getByRole("option", { name: "Outbound", exact: true }).click();
  const routes = main.getByRole("table", { name: "Observed traffic by Outbound" });
  await expect(routes.getByRole("row").filter({ hasText: "Tokyo 01" })).toContainText("64.29%");
  await expect(routes.getByRole("row").filter({ hasText: "Singapore 01" })).toContainText("35.71%");
  expect(await routes.getByRole("columnheader").evaluateAll((headers) => headers.every((header) => {
    const range = document.createRange();
    range.selectNodeContents(header);
    const text = range.getBoundingClientRect();
    const cell = header.getBoundingClientRect();
    return text.left >= cell.left - 0.5 && text.right <= cell.right + 0.5;
  }))).toBe(true);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  const [jsonDownload] = await Promise.all([page.waitForEvent("download"), main.getByRole("button", { name: "Export JSON" }).click()]);
  expect(jsonDownload.suggestedFilename()).toBe("singdeck-traffic-outbound.json");
  const json = JSON.parse(await readFile(await jsonDownload.path(), "utf8"));
  expect(json).toMatchObject({ dimension: "outbound", incomplete: true, timeBasis: "received_at", groups: [
    { label: "Tokyo 01", shareBasisPoints: 6429 }, { label: "Singapore 01", shareBasisPoints: 3571 },
  ] });
  expect(typeof json.observedUploadBytes).toBe("string");
  expect(await readFile(await jsonDownload.path(), "utf8")).not.toContain("api.github.com");

  const [csvDownload] = await Promise.all([page.waitForEvent("download"), main.getByRole("button", { name: "Export CSV" }).click()]);
  expect(csvDownload.suggestedFilename()).toBe("singdeck-traffic-outbound.csv");
  const csv = await readFile(await csvDownload.path(), "utf8");
  expect(csv).toContain(",received_at,");
  expect(csv).toContain('true,"Tokyo 01",');
  expect(csv).not.toContain("203.0.113.");

  const chartRegion = main.getByRole("region", { name: "Core traffic rate" });
  const chart = chartRegion.getByRole("application");
  await chart.focus();
  await expect(chart).toBeFocused();
  await page.clock.fastForward(120_000);
  await page.clock.runFor(200);
  await expect(chartRegion.getByText("No samples in this window", { exact: true })).toBeVisible();
  await expect(chartRegion).toBeFocused();

  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});

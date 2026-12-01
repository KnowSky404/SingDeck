import { expect, test, type Locator } from "@playwright/test";

async function expectSameRow(left: Locator, right: Locator) {
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();
  await expect.poll(async () => {
    const [a, b] = await Promise.all([left.boundingBox(), right.boundingBox()]);
    if (!a || !b) return false;
    return a.x + a.width <= b.x && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 2;
  }).toBe(true);
}

test("view actions stay beside their page headings", async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/");
  await page.getByRole("button", { name: "Explore demo", exact: true }).click();
  const nav = page.getByRole("navigation", { name: isMobile ? "Mobile navigation" : "Main navigation" });
  const main = page.getByRole("main");

  await expectSameRow(
    main.getByRole("heading", { level: 1, name: "Overview" }),
    main.getByRole("button", { name: "Customize Overview" }),
  );

  await nav.getByRole("link", { name: "Outbounds" }).click();
  await expectSameRow(
    main.getByRole("heading", { level: 1, name: "Outbounds" }),
    main.getByRole("radiogroup", { name: "Outbound view" }),
  );
  await expectSameRow(
    main.getByRole("radiogroup", { name: "Node layout" }),
    main.getByRole("button", { name: "Test all groups" }),
  );
  await main.getByRole("radio", { name: "All outbounds", exact: true }).click();
  await expectSameRow(
    main.getByRole("combobox", { name: "Protocol filter" }),
    main.getByRole("combobox", { name: "Sort outbounds" }),
  );
  await expectSameRow(
    main.getByRole("radiogroup", { name: "Outbound layout" }),
    main.getByRole("button", { name: /^Test matching nodes/ }),
  );

  await nav.getByRole("link", { name: "Diagnostics" }).click();
  await expectSameRow(
    main.getByRole("heading", { level: 1, name: "Diagnostics" }),
    main.getByRole("radiogroup", { name: "Diagnostic tool" }),
  );

  await nav.getByRole("link", { name: "Logs" }).click();
  const logs = main.getByRole("heading", { level: 1, name: "Logs" });
  await expectSameRow(logs, main.getByRole("button", { name: "Pause" }));
  await expectSameRow(logs, main.getByRole("switch", { name: "Auto scroll" }));
});

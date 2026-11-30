import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { chromium, expect, type Browser } from "@playwright/test";
import { build, preview, type Plugin } from "vite";

const port = 15960;
const origin = `http://127.0.0.1:${port}`;
const viewport = { width: 1280, height: 720 };
const pageSize = 60;
const repetitions = 3;
const script = "scripts/measure-outbound-capacity.ts";
type FixtureWindow = { outboundCapacity: { count: number; update: number; tasks: PerformanceEntry[] } };

function fixturePlugin(): Plugin {
  const file = resolve("src/mocks/client.ts");
  const subscribe = "    async *subscribeOutbounds(_, opts) {";
  const before = "          yield clone(OutboundListSchema, create(OutboundListSchema, {";
  return {
    name: "benchmark-synthetic-outbounds",
    enforce: "pre",
    transform(source, id) {
      if (id !== file) return;
      assert.equal(source.split(subscribe).length, 2, "Outbound fixture subscription changed");
      assert.equal(source.split(before).length, 2, "Outbound fixture source changed");
      const start = source.indexOf(subscribe);
      const publish = "        if (seen !== revision) {\n          seen = revision;";
      assert.equal(source.slice(start, source.indexOf(before)).split(publish).length, 2, "Outbound fixture revision changed");
      source = source.slice(0, start) + source.slice(start).replace(
        "      let seen = -1;",
        "      let seen = -1;\n      let fixtureUpdate = -1;",
      ).replace(publish, `        const nextUpdate = globalThis.outboundCapacity.update;
        if (seen !== revision || fixtureUpdate !== nextUpdate) {
          seen = revision;
          fixtureUpdate = nextUpdate;`);
      return source.replace(before, `          for (let i = unique.size; i < globalThis.outboundCapacity.count; i++) {
            const tag = fixtureUpdate && i === globalThis.outboundCapacity.count - 1
              ? 'Capacity revision ' + fixtureUpdate
              : 'Capacity node ' + String(i).padStart(5, '0');
            unique.set(tag, create(GroupItemSchema, { tag, type: i % 2 ? 'direct' : 'vless' }));
          }
${before}`);
    },
  };
}

async function sample(browser: Browser, count: number, observeUpdates = false) {
  const context = await browser.newContext({ viewport, locale: "en-US", serviceWorkers: "block" });
  try {
    const blocked: string[] = [];
    await context.route("**/*", (route) => {
      const target = new URL(route.request().url()).origin;
      if (target === origin) return route.continue();
      blocked.push(target);
      return route.abort();
    });
    await context.addInitScript((count) => {
      const tasks: PerformanceEntry[] = [];
      Object.assign(globalThis, { outboundCapacity: { count, update: 0, tasks } });
      new PerformanceObserver((list) => tasks.push(...list.getEntries())).observe({ type: "longtask" });
    }, count);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    async function measuredFrame(action: () => Promise<void>) {
      const start = performance.now();
      await action();
      await page.evaluate(() => new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ));
      return Math.round(performance.now() - start);
    }

    await page.goto(origin);
    await page.getByRole("button", { name: "Explore demo", exact: true }).click();
    await expect(page.getByText("Mock mode", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Outbounds", exact: true }).first().click();
    const startedAt = await page.evaluate(() => performance.now());
    const list = page.getByRole("list", { name: "All outbounds", exact: true });
    const inventoryMs = await measuredFrame(async () => {
      await page.getByRole("radio", { name: "All outbounds", exact: true }).click();
      await expect(list.getByRole("listitem")).toHaveCount(pageSize);
      await expect(page.getByText(`Page 1 / ${Math.ceil(count / pageSize)}`, { exact: true })).toBeVisible();
    });
    const cdp = await context.newCDPSession(page);
    const heapMiB = async () => {
      const { usedSize } = await cdp.send("Runtime.getHeapUsage");
      return Math.round(usedSize / (1024 * 1024) * 10) / 10;
    };
    const firstPageHeapMiB = await heapMiB();
    const tag = "Capacity node " + String(count - 1).padStart(5, "0");
    const search = page.getByRole("textbox", { name: "Search outbounds", exact: true });
    const searchMs = await measuredFrame(async () => {
      await search.fill(tag);
      await expect(list.getByRole("listitem")).toHaveCount(1);
      await expect(list.getByText(tag, { exact: true })).toBeVisible();
    });
    const longestTask = (start: number) => page.evaluate((start) => {
      const { tasks } = (globalThis as unknown as FixtureWindow).outboundCapacity;
      return Math.max(0, ...tasks.filter((entry) => entry.startTime >= start).map((entry) => entry.duration));
    }, start);
    const longestTaskMs = await longestTask(startedAt);
    let steady;
    if (observeUpdates) {
      await search.fill("Capacity revision");
      await expect(list.getByRole("listitem")).toHaveCount(0);
      const steadyStart = await page.evaluate(() => performance.now());
      const measurements = [];
      for (let update = 1; update <= 4; update++) {
        await delay(2_000);
        const observedMs = await measuredFrame(async () => {
          await page.evaluate((revision) => { (globalThis as unknown as FixtureWindow).outboundCapacity.update = revision; }, update);
          await expect(list.getByRole("listitem")).toHaveCount(1);
          await expect(list.getByText("Capacity revision " + update, { exact: true })).toBeVisible();
        });
        measurements.push({ update, observedMs, heapMiB: await heapMiB() });
      }
      const elapsedMs = await page.evaluate((start) => Math.round(performance.now() - start), steadyStart);
      const steadyLongestTaskMs = await longestTask(steadyStart);
      await page.getByRole("link", { name: "Overview", exact: true }).click();
      await expect(list).toHaveCount(0);
      const returnMs = await measuredFrame(async () => {
        await page.getByRole("link", { name: "Outbounds", exact: true }).first().click();
        await expect(list.getByRole("listitem")).toHaveCount(pageSize);
      });
      steady = { elapsedMs, longestTaskMs: steadyLongestTaskMs, returnMs, measurements };
    }
    assert.deepEqual(blocked, [], "The fixture attempted to contact another origin");
    assert.deepEqual(errors, [], "The dashboard reported a browser error");
    return { count, rendered: pageSize, inventoryMs, searchMs, longestTaskMs, heapMiB: firstPageHeapMiB, steady };
  } finally {
    await context.close();
  }
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const source = git("rev-parse", "HEAD");
const status = git("status", "--porcelain=v1", "--untracked-files=all").split("\n").filter(Boolean);
const allowed = [script, "docs/verification.md"];
assert.deepEqual(status.filter((line) => !allowed.includes(line.slice(3))), [], "Benchmark requires clean application source and configuration");
const scriptSha256 = createHash("sha256").update(await readFile(script)).digest("hex");
const directory = await mkdtemp(join(tmpdir(), "singdeck-outbound-capacity-"));
const outDir = join(directory, "dist");
try {
  await build({ envFile: false, plugins: [fixturePlugin()], build: { outDir }, logLevel: "error" });
  const assets = (await readdir(join(outDir, "assets"))).filter((file) => /\.(js|css)$/.test(file));
  let fixtureAssetGzipBytes = 0;
  for (const file of assets)
    fixtureAssetGzipBytes += gzipSync(await readFile(join(outDir, "assets", file)), { level: 9 }).byteLength;
  const server = await preview({ build: { outDir }, preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  try {
    const browser = await chromium.launch();
    try {
      await sample(browser, 1_000);
      const samples = [];
      for (let run = 0; run < repetitions; run++) {
        for (const count of [1_000, 10_000, 20_000])
          samples.push(await sample(browser, count, run === 0 && count === 20_000));
      }
      const report = {
        source, status, scriptSha256, bun: process.versions.bun,
        platform: process.platform, architecture: process.arch, logicalCpus: availableParallelism(),
        browser: browser.version(), viewport, repetitions, fixtureAssetGzipBytes, samples,
      };
      const reportFile = join(directory, "measurements.json");
      await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n");
      console.log(reportFile);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
} finally {
  await rm(outDir, { recursive: true, force: true });
}

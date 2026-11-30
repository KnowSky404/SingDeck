import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium, expect, type Browser } from "@playwright/test";
import { build, preview, type Plugin } from "vite";
import { LOG_LIMIT } from "../src/api/state";

const port = 15973;
const origin = `http://127.0.0.1:${port}`;
const viewport = { width: 1280, height: 720 };
const pageSize = 200;
const batchSize = 1_000;
const counts = [1_000, 10_000, 12_000];
const repetitions = 2;
const steadyBatchSize = 200;
const steadyIntervalMs = 1_500;
const steadyRounds = 4;
const scriptFile = "scripts/measure-log-capacity.ts";
const mockFile = "src/mocks/client.ts";
type FixtureWindow = { logCapacity: { target: number; longTasks: number[] } };

function fixturePlugin(): Plugin {
  const file = resolve(mockFile);
  const from = "    async *subscribeLog(_, opts) {";
  const to = "    async clearLogs(_, opts) {";
  // Replace only the Demo generator. All publications and rendering use the application path.
  const generator = String.raw`    async *subscribeLog(_, opts) {
      const signal = opts?.signal ?? new AbortController().signal;
      const fixture = globalThis.logCapacity;
      let seen = 0;
      while (!signal.aborted) {
        check();
        if (fixture.target > seen) {
          const start = seen;
          seen = fixture.target;
          yield create(LogSchema, {
            reset: start === 0,
            messages: Array.from({ length: seen - start }, (_, index) => ({
              level: LogLevel.INFO,
              message: "\u001b[1mrouter:\u001b[0m capacity log #" + String(start + index + 1).padStart(6, "0"),
            })),
          });
        }
        await delay(50, signal);
      }
    },
`;
  return {
    name: "benchmark-synthetic-logs",
    enforce: "pre",
    transform(source, id) {
      if (id !== file) return;
      assert.equal(source.split(from).length, 2, "Demo log generator changed");
      assert.equal(source.split(to).length, 2, "Demo log generator boundary changed");
      const end = source.indexOf(to);
      assert(source.indexOf(from) < end, "Demo log generator ordering changed");
      return source.slice(0, source.indexOf(from)) + generator + source.slice(end);
    },
  };
}

async function sample(browser: Browser, count: number, observeSteady = false) {
  const context = await browser.newContext({ viewport, locale: "en-US", reducedMotion: "reduce", serviceWorkers: "block" });
  try {
    const blocked: string[] = [];
    await context.route("**/*", (route) => {
      const target = new URL(route.request().url()).origin;
      if (target === origin) return route.continue();
      blocked.push(target);
      return route.abort();
    });
    await context.addInitScript((target) => {
      const longTasks: number[] = [];
      Object.assign(globalThis, { logCapacity: { target, longTasks } });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push(entry.duration);
      }).observe({ type: "longtask", buffered: true });
    }, batchSize);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("requestfailed", (request) => errors.push(request.failure()?.errorText ?? "request failed"));
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const explore = page.getByRole("button", { name: "Explore demo", exact: true });
    const logsLink = page.getByRole("link", { name: "Logs", exact: true });
    const rows = page.getByLabel("Log messages", { exact: true }).locator(".log-message");
    const search = page.getByRole("textbox", { name: "Search logs", exact: true });
    const history = page.getByRole("group", { name: "Log history pages", exact: true });
    const format = (value: number) => value.toLocaleString("en-US");
    const label = (sequence: number) => `router: capacity log #${String(sequence).padStart(6, "0")}`;

    async function measured(action: () => Promise<void>) {
      const start = performance.now();
      await action();
      await page.evaluate(() => new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      ));
      return Math.round(performance.now() - start);
    }
    async function expectPage(delivered: number, offset = 0) {
      const retained = Math.min(delivered, LOG_LIMIT);
      const last = retained - offset;
      const first = Math.max(1, last - pageSize + 1);
      await expect(history.getByText(`${format(first)}–${format(last)} of ${format(retained)} matching logs`, { exact: true })).toBeVisible();
      await expect(rows).toHaveCount(last - first + 1);
      await expect(rows.first()).toHaveText(label(delivered - retained + first));
      await expect(rows.last()).toHaveText(label(delivered - offset));
    }
    async function heapMiB() {
      const { usedSize } = await cdp.send("Runtime.getHeapUsage");
      return Math.round(usedSize / 1024 ** 2 * 10) / 10;
    }
    async function append(delivered: number) {
      return measured(async () => {
        await page.evaluate((target) => {
          (globalThis as unknown as FixtureWindow).logCapacity.target = target;
        }, delivered);
        await expectPage(delivered);
      });
    }

    await page.goto(origin);
    const demoStart = performance.now();
    await explore.click();
    await expect(page.getByText("Mock mode", { exact: true })).toBeVisible();
    const initialNavigationMs = await measured(async () => {
      await logsLink.click();
      await expectPage(batchSize);
    });
    const demoToRowsMs = Math.round(performance.now() - demoStart);
    await expect(rows.last().getByText("router:", { exact: true })).toHaveCSS("font-weight", "700");

    const appendMs = [];
    for (let delivered = batchSize * 2; delivered <= count; delivered += batchSize) {
      appendMs.push(await append(delivered));
    }
    const loadedHeapMiB = await heapMiB();
    const pageTurnMs = await measured(async () => {
      await history.getByRole("button", { name: "Older logs", exact: true }).click();
      await expectPage(count, pageSize);
    });
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expectPage(count);
    const searchMs = await measured(async () => {
      await search.fill(label(count));
      await expect(rows).toHaveText([label(count)]);
    });
    if (count > LOG_LIMIT) {
      const oldest = count - LOG_LIMIT + 1;
      await search.fill(label(oldest));
      await expect(rows).toHaveText([label(oldest)]);
      await search.fill(label(oldest - 1));
      await expect(rows).toHaveCount(0);
    }
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
    const routeReturnMs = await measured(async () => {
      await logsLink.click();
      await expectPage(count);
    });

    const steady = [];
    if (observeSteady) {
      const start = performance.now();
      steady.push({ elapsedMs: 0, delivered: count, heapMiB: await heapMiB() });
      for (let round = 1; round <= steadyRounds; round++) {
        await page.waitForTimeout(steadyIntervalMs);
        const delivered = count + round * steadyBatchSize;
        const visibleMs = await append(delivered);
        steady.push({ elapsedMs: Math.round(performance.now() - start), delivered, heapMiB: await heapMiB(), visibleMs });
      }
    }
    const taskDurations = await page.evaluate(() => (globalThis as unknown as FixtureWindow).logCapacity.longTasks);
    const { metrics } = await cdp.send("Performance.getMetrics");
    const browserWorkMs = Object.fromEntries(metrics
      .filter(({ name }) => ["LayoutDuration", "RecalcStyleDuration", "ScriptDuration"].includes(name))
      .map(({ name, value }) => [name, Math.round(value * 1_000)]));
    assert.deepEqual(blocked, [], "The fixture attempted to contact another origin");
    assert.deepEqual(errors, [], "The dashboard reported a page or network error");
    return {
      count, retained: Math.min(count, LOG_LIMIT), rendered: pageSize, initialNavigationMs, demoToRowsMs,
      routeReturnMs, searchMs, pageTurnMs, appendMs, loadedHeapMiB, steady, browserWorkMs,
      longTasks: { count: taskDurations.length, longestMs: Math.max(0, ...taskDurations) },
    };
  } finally {
    await context.close();
  }
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const source = git("rev-parse", "HEAD");
const worktreeStatus = git("status", "--porcelain=v1", "--untracked-files=all").split("\n").filter(Boolean);
const benchmarkFiles = ["docs/verification.md", scriptFile];
assert.deepEqual(worktreeStatus.filter((line) => !benchmarkFiles.includes(line.slice(3))), [],
  "Benchmark requires clean application source and configuration");
const sha256 = async (file: string) => createHash("sha256").update(await readFile(file)).digest("hex");
const inputHashes = Object.fromEntries(await Promise.all([scriptFile, mockFile, "bun.lock"].map(async (file) =>
  [file, await sha256(file)],
)));
const directory = await mkdtemp(join(tmpdir(), "singdeck-log-capacity-"));
const outDir = join(directory, "dist");
try {
  await build({ envFile: false, plugins: [fixturePlugin()], build: { outDir }, logLevel: "error" });
  const assets = (await readdir(join(outDir, "assets"))).filter((file) => /\.(js|css)$/.test(file));
  let fixtureAssetGzipBytes = 0;
  for (const asset of assets) {
    fixtureAssetGzipBytes += gzipSync(await readFile(join(outDir, "assets", asset)), { level: 9 }).byteLength;
  }
  const server = await preview({ build: { outDir }, preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  try {
    const browser = await chromium.launch();
    try {
      await sample(browser, batchSize);
      const samples = [];
      for (let run = 0; run < repetitions; run++) {
        for (const count of counts) samples.push(await sample(browser, count, run === 0 && count === counts.at(-1)));
      }
      const report = {
        source, worktreeStatus, inputHashes, fixtureAssetCount: assets.length, fixtureAssetGzipBytes,
        bun: process.versions.bun, platform: process.platform, architecture: process.arch,
        logicalCpus: availableParallelism(), browser: browser.version(), viewport,
        repetitions, batchSize, steadyBatchSize, steadyIntervalMs, steadyRounds, samples,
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

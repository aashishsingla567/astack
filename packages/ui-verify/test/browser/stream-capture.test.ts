import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { readBundleAsRecording, readBundleMeta } from "../../src/bundle.ts";
import { attachCapture, type ReplayBrowserContext } from "../../src/capture/attach.ts";
import { runCheck } from "../../src/check.ts";
import { writeJSON } from "../../src/fsutil.ts";
import { command, freePort, readJSON } from "../../src/proc.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { isRecord, parse } from "../../src/schema.ts";
import { verdictRecordSchema, type RrwebEvent } from "../../src/types.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(packageDir, "src/cli.ts");
const fixtureDir = path.join(packageDir, "examples/fixture");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function setupFixtureRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await fs.rm(path.join(root, ".ui-verify"), { recursive: true, force: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });

  // Link dependencies and `@aashishsingla567/ui-verify` so `./playwright` resolves via package exports.
  const nm = path.join(root, "node_modules");
  await fs.mkdir(path.join(nm, "@aashishsingla567"), { recursive: true });
  for (const entry of await fs.readdir(path.join(packageDir, "node_modules"))) {
    if (entry === "@aashishsingla567") continue;
    await fs.symlink(
      path.join(packageDir, "node_modules", entry),
      path.join(nm, entry),
      "dir",
    );
  }
  await fs.symlink(packageDir, path.join(nm, "@aashishsingla567", "ui-verify"), "dir");
  return root;
}

function inputTexts(events: RrwebEvent[]): string[] {
  const values: string[] = [];
  for (const event of events) {
    if (
      event.type === EventType.IncrementalSnapshot &&
      isRecord(event.data) &&
      event.data.source === 5 &&
      typeof event.data.text === "string"
    ) {
      values.push(event.data.text);
    }
  }
  return values;
}

test("recorder batches events by ~100ms time and >=256KB size while keeping navigation tail", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-stream-browser-"));
  cleanups.push(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const bundleDir = path.join(tempRoot, "bundle");

  const delivered: Array<{
    count: number;
    bytes: number;
    final: boolean;
    ts: number;
    firstTs: number | undefined;
    lastTs: number | undefined;
    ndjson: string;
    hasSnapshot: boolean | undefined;
    hasEnd: boolean | undefined;
  }> = [];

  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/second") {
      res.end("<!doctype html><html><body><h1>Second page</h1></body></html>");
      return;
    }
    res.end(
      '<!doctype html><html><body><input id="field" type="text"><div id="log"></div></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  cleanups.push(() => context.close());

  const observedContext: ReplayBrowserContext = {
    on: (event, listener) => context.on(event, listener),
    pages: () => context.pages(),
    addInitScript: (script) => context.addInitScript(script),
    exposeBinding: (name, callback) =>
      context.exposeBinding(name, async (source, value) => {
        if (
          name === "__uiVerifyReplayBatch" &&
          source.frame === source.page.mainFrame() &&
          isRecord(value) &&
          typeof value.ndjson === "string"
        ) {
          delivered.push({
            count: typeof value.count === "number" ? value.count : 0,
            bytes: Buffer.byteLength(value.ndjson, "utf8"),
            final: Boolean(value.final),
            ts: Date.now(),
            firstTs: typeof value.firstTs === "number" ? value.firstTs : undefined,
            lastTs: typeof value.lastTs === "number" ? value.lastTs : undefined,
            ndjson: value.ndjson,
            hasSnapshot: typeof value.hasSnapshot === "boolean" ? value.hasSnapshot : undefined,
            hasEnd: typeof value.hasEnd === "boolean" ? value.hasEnd : undefined,
          });
        }
        return callback(source, value);
      }),
  };

  const capture = await attachCapture(observedContext, {
    bundleDir,
    caseId: "STREAM-1",
    runId: "stream-run",
    head: "head123",
  });

  const page = await context.newPage();
  await page.goto(`${baseUrl}/first`);
  // Initial DOM snapshot + meta should flush via the 100ms timer without calling stop().
  await page.waitForTimeout(250);
  const initialCount = delivered.length;
  assert.ok(initialCount >= 1, `expected initial 100ms batch flush, got ${delivered.length}`);

  // Small mutation triggers another timed flush after ~100ms, well below 256KB.
  const beforeTyping = delivered.length;
  await page.locator("#field").pressSequentially("TimedBatchText");
  await page.waitForTimeout(250);
  const typingBatches = delivered.slice(beforeTyping);
  assert.ok(
    delivered.length > initialCount,
    "expected ~100ms time-based flush after input event",
  );
  const timedBatch = typingBatches.find((b) => b.ndjson.includes("TimedBatchText"));
  assert.ok(
    timedBatch,
    `expected batch covering TimedBatchText, got ${JSON.stringify(typingBatches)}`,
  );
  assert.ok(
    timedBatch.count > 1,
    `expected batched delivery (count > 1), got count=${timedBatch.count}`,
  );
  if (typeof timedBatch.firstTs !== "number" || typeof timedBatch.lastTs !== "number") {
    throw new Error("expected firstTs and lastTs on timed batch");
  }
  assert.ok(timedBatch.ts >= timedBatch.lastTs, "expected delivery after last event in batch");
  const deliveryDelay = timedBatch.ts - timedBatch.firstTs;
  assert.ok(
    deliveryDelay >= 90 && deliveryDelay <= 250,
    `expected timed batch delivery delay in [90, 250] ms, got ${deliveryDelay} ms`,
  );

  // Large payload (>= 256KB) flushes promptly due to the byte threshold before stop().
  const beforeLarge = delivered.length;
  const bigPayload = "X".repeat(280_000);
  await page.evaluate((text) => {
    const log = document.querySelector("#log");
    if (log) log.textContent = text;
  }, bigPayload);
  await page.waitForTimeout(50);
  assert.ok(
    delivered.slice(beforeLarge).some((b) => b.bytes >= 256 * 1024),
    `expected immediate >=256KB batch flush, got ${JSON.stringify(delivered.slice(beforeLarge))}`,
  );

  // Emit an input event ~5ms before navigation and verify pagehide flushes it into doc-1.
  await page.locator("#field").fill("PreNavTail5ms");
  await page.waitForTimeout(5);
  await page.goto(`${baseUrl}/second`);
  await page.waitForTimeout(200);

  const finalizedMeta = await capture.stop();
  assert.equal(finalizedMeta.documents.length, 2);

  const meta = await readBundleMeta(bundleDir);
  assert.equal(meta.status, "recorded");
  assert.ok(
    delivered.every(
      (b) => typeof b.hasSnapshot === "boolean" && typeof b.hasEnd === "boolean",
    ),
    "expected every batch from page to include boolean hasSnapshot and hasEnd",
  );
  const preNavBatch = delivered.find((b) => b.ndjson.includes("PreNavTail5ms"));
  assert.ok(preNavBatch, "expected delivered batch holding PreNavTail5ms");
  assert.equal(
    preNavBatch.final,
    true,
    "expected pagehide flush to mark PreNavTail5ms batch final: true",
  );
  const recording = await readBundleAsRecording(bundleDir);
  const firstDoc = recording.documents[0];
  const secondDoc = recording.documents[1];
  assert.ok(firstDoc && secondDoc);
  assert.ok(
    inputTexts(firstDoc.events).includes("PreNavTail5ms"),
    `expected pre-navigation 5ms tail event in doc-1, got ${JSON.stringify(inputTexts(firstDoc.events))}`,
  );
  assert.match(secondDoc.url ?? "", /\/second$/);
}, 60_000);

test("examples/fixture check exercises ./playwright export, prints PASS and RESULT, writes bundles and verdicts.jsonl, and encodes video", async () => {
  const root = await setupFixtureRoot("ui-verify-fixture-check-");

  const lookOut = await command([process.execPath, "run", cliPath, "look", "/"], {
    cwd: root,
  });
  assert.equal(lookOut.code, 0);
  assert.match(lookOut.stdout, /^PAGE http:\/\/127\.0\.0\.1:\d+\//m);
  assert.match(lookOut.stdout.trimEnd(), /RESULT 1 page, 0 grids$/);

  const checkOut = await command([process.execPath, "run", cliPath, "check"], {
    cwd: root,
  });
  assert.equal(checkOut.code, 0);
  const lines = checkOut.stdout.trimEnd().split("\n");
  assert.ok(lines.length <= 12, `expected <= 12 lines, got ${lines.length}:\n${checkOut.stdout}`);
  const passLines = lines.filter((l) => l.startsWith("PASS "));
  assert.equal(passLines.length, 3);
  const runLine = lines.find((l) => l.startsWith("RUN "));
  assert.ok(runLine, `missing RUN line in:\n${checkOut.stdout}`);
  assert.equal(lines.at(-1), "RESULT 3 passed");

  const runRel = runLine.slice(4).split(/\s{2,}/)[0]?.trim();
  assert.ok(runRel);
  const runDir = path.resolve(root, runRel);

  const verdictsText = await fs.readFile(path.join(runDir, "verdicts.jsonl"), "utf8");
  const verdicts = verdictsText
    .trim()
    .split("\n")
    .map((line) => parse(verdictRecordSchema, JSON.parse(line), "verdicts.jsonl line"));
  assert.equal(verdicts.length, 3);
  for (const v of verdicts) {
    assert.equal(v.kind, "test");
    assert.equal(v.status, "passed");
    assert.ok(v.bundlePath);
    const meta = await readBundleMeta(v.bundlePath);
    assert.equal(meta.status, "recorded");
  }
  const popupVerdict = verdicts.find(
    (v) => v.kind === "test" && v.title.includes("both source pages retain evidence"),
  );
  assert.ok(popupVerdict && popupVerdict.kind === "test" && popupVerdict.bundlePath);
  const popupMeta = await readBundleMeta(popupVerdict.bundlePath);
  assert.ok(popupMeta.documents.length >= 2);

  const resultJson: unknown = await readJSON(path.join(runDir, "result.json"));
  assert.ok(isRecord(resultJson) && resultJson.executionStatus === "passed");
  assert.equal(resultJson.evidenceStatus, "complete-per-page");
  assert.ok(isRecord(resultJson.testFiles) && Object.keys(resultJson.testFiles).length === 1);

  const videoOut = await command([process.execPath, "run", cliPath, "video", runDir], {
    cwd: root,
  });
  assert.equal(videoOut.code, 0);
  assert.match(videoOut.stdout, /^FILE .*review\.mp4$/m);
  assert.equal(videoOut.stdout.trimEnd().split("\n").at(-1), "RESULT 1 video encoded");
  await fs.access(path.join(runDir, "review.mp4"));
}, 90_000);

test("cli check reports FAIL with Named things here, records FAIL bundle, and exits 1", async () => {
  const root = await setupFixtureRoot("ui-verify-fixture-fail-");
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { expect, test } from "@aashishsingla567/ui-verify/playwright";

test("fails on missing button", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Missing" })).toBeVisible({ timeout: 300 });
});
`,
  );

  const checkOut = await command([process.execPath, "run", cliPath, "check"], {
    cwd: root,
    allowFailure: true,
  });
  assert.equal(checkOut.code, 1);
  assert.match(checkOut.stdout, /^FAIL form > fails on missing button/m);
  assert.match(checkOut.stdout, /Named things here:.*button "Save account"/);
  assert.equal(checkOut.stdout.trimEnd().split("\n").at(-1), "RESULT 0 passed, 1 failed");

  const runLine = checkOut.stdout.split("\n").find((l) => l.startsWith("RUN "));
  assert.ok(runLine, `missing RUN line in:\n${checkOut.stdout}`);
  const runRel = runLine.slice(4).split(/\s{2,}/)[0]?.trim();
  assert.ok(runRel);
  const runDir = path.resolve(root, runRel);
  const verdicts = (await fs.readFile(path.join(runDir, "verdicts.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => parse(verdictRecordSchema, JSON.parse(line), "verdicts.jsonl line"));
  assert.equal(verdicts.length, 1);
  const failVerdict = verdicts[0];
  assert.ok(failVerdict && failVerdict.kind === "test");
  assert.equal(failVerdict.status, "failed");
  assert.ok(failVerdict.bundlePath, "failing case verdict must have bundlePath");
  const meta = await readBundleMeta(failVerdict.bundlePath);
  assert.equal(meta.status, "recorded");
  assert.ok(meta.documents.length >= 1);
}, 60_000);

test("cli check snapshots Named things here on timedOut click on a missing element", async () => {
  const root = await setupFixtureRoot("ui-verify-fixture-timeout-");
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { test } from "@aashishsingla567/ui-verify/playwright";

test("times out clicking missing button", async ({ page }) => {
  test.setTimeout(800);
  await page.goto("/");
  await page.getByRole("button", { name: "Missing" }).click();
});
`,
  );

  const checkOut = await command([process.execPath, "run", cliPath, "check"], {
    cwd: root,
    allowFailure: true,
  });
  assert.equal(checkOut.code, 1);
  assert.match(checkOut.stdout, /^FAIL form > times out clicking missing button \(timed out\)/m);
  assert.match(checkOut.stdout, /Named things here:.*button "Save account"/);
  assert.equal(checkOut.stdout.trimEnd().split("\n").at(-1), "RESULT 0 passed, 1 failed");
}, 60_000);

test("check overlay strips retries, repeatEach, globalSetup/globalTeardown, and non-Chromium projects", async () => {
  const root = await setupFixtureRoot("ui-verify-fixture-overlay-");
  await fs.writeFile(
    path.join(root, "global-setup.ts"),
    `export default function () { throw new Error("globalSetup must be cleared by overlay"); }\n`,
  );
  await fs.writeFile(
    path.join(root, "global-teardown.ts"),
    `export default function () { throw new Error("globalTeardown must be cleared by overlay"); }\n`,
  );
  await fs.writeFile(
    path.join(root, "playwright.config.ts"),
    `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  retries: 2,
  repeatEach: 3,
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts",
  projects: [
    { name: "firefox", retries: 2, repeatEach: 2, use: { browserName: "firefox" } },
    { name: "chromium", retries: 2, repeatEach: 2, use: { browserName: "chromium" } },
  ],
});
`,
  );
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { expect, test } from "@aashishsingla567/ui-verify/playwright";
test("single pass in chromium", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading")).toHaveText("Synthetic account form");
});
`,
  );

  const checkOut = await command([process.execPath, "run", cliPath, "check"], {
    cwd: root,
  });
  assert.equal(checkOut.code, 0);
  const passLines = checkOut.stdout.split("\n").filter((l) => l.startsWith("PASS "));
  assert.equal(passLines.length, 1);
  assert.equal(checkOut.stdout.trimEnd().split("\n").at(-1), "RESULT 1 passed");
}, 60_000);

test("check honors playwrightProject in ui-verify.json and reports missing project cleanly", async () => {
  const root = await setupFixtureRoot("ui-verify-fixture-pw-project-");
  await fs.writeFile(
    path.join(root, "playwright.config.ts"),
    `import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  projects: [
    { name: "chromium-primary", use: { browserName: "chromium", viewport: { width: 1280, height: 800 } } },
    { name: "chromium-alt", retries: 2, repeatEach: 2, use: { browserName: "chromium", viewport: { width: 800, height: 600 } } },
  ],
});
`,
  );
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { expect, test } from "@aashishsingla567/ui-verify/playwright";
test("uses chosen playwrightProject", async ({ page }, testInfo) => {
  expect(testInfo.project.name).toBe("chromium-alt");
  await page.goto("/");
  await expect(page.getByRole("heading")).toHaveText("Synthetic account form");
});
`,
  );
  await writeJSON(path.join(root, "ui-verify.json"), {
    serve: ["node", "server.ts", "{PORT}"],
    readyUrl: "/",
    identityHeader: "x-ui-verify-run",
    testsDir: "tests",
    playwrightConfig: "playwright.config.ts",
    playwrightProject: "chromium-alt",
    serverTimeoutMs: 10000,
    caseTimeoutMs: 10000,
  });

  const checkOut = await command([process.execPath, "run", cliPath, "check"], { cwd: root });
  assert.equal(checkOut.code, 0);
  assert.equal(checkOut.stdout.trimEnd().split("\n").at(-1), "RESULT 1 passed");

  await writeJSON(path.join(root, "ui-verify.json"), {
    serve: ["node", "server.ts", "{PORT}"],
    readyUrl: "/",
    identityHeader: "x-ui-verify-run",
    testsDir: "tests",
    playwrightConfig: "playwright.config.ts",
    playwrightProject: "nonexistent-project",
    serverTimeoutMs: 10000,
    caseTimeoutMs: 10000,
  });
  const missingOut = await command([process.execPath, "run", cliPath, "check"], {
    cwd: root,
    allowFailure: true,
  });
  assert.equal(missingOut.code, 2);
  assert.match(missingOut.stdout, /nonexistent-project/);
  assert.match(missingOut.stdout, /playwrightProject/);
}, 60_000);

test("record handles SIGINT cleanly, prints RESULT recorded, and finalizes bundle meta", async () => {
  const root = await setupFixtureRoot("ui-verify-record-sigint-");
  await writeJSON(path.join(root, "ui-verify.json"), {
    artifactsDir: "custom-runs",
  });

  let pageReady = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/ready") {
      pageReady = true;
      res.setHeader("content-type", "text/plain");
      res.end("ok");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(
      '<!doctype html><html><body><h1>Record Target</h1><script>fetch("/ready");</script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const targetUrl = `http://127.0.0.1:${address.port}/`;

  const child = spawn(
    process.execPath,
    ["run", cliPath, "record", "--url", targetUrl, "--root", root, "--headless"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  cleanups.push(() => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 20_000;
  while (!pageReady && Date.now() < deadline) {
    assert.equal(child.exitCode, null, `record exited early: ${stdout}\n${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(pageReady, true, `local page did not load in time: ${stdout}\n${stderr}`);
  await new Promise((r) => setTimeout(r, 250));

  child.kill("SIGINT");
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 0, `expected exit 0, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);
  assert.match(stdout, /^RESULT recorded:/m, `missing RESULT recorded in:\n${stdout}`);

  const fileLine = stdout.split("\n").find((l) => l.startsWith("FILE "));
  assert.ok(fileLine, `missing FILE line in:\n${stdout}`);
  const bundleDir = fileLine.slice(5).trim();
  const relBundle = path.relative(root, bundleDir);
  assert.ok(relBundle.startsWith(`custom-runs${path.sep}`), `expected custom-runs, got ${relBundle}`);
  const meta = await readBundleMeta(bundleDir);
  assert.equal(meta.status, "recorded");
  assert.ok(meta.documents.length >= 1);

  const runDir = path.resolve(bundleDir, "../..");
  const resultJson: unknown = await readJSON(path.join(runDir, "result.json"));
  assert.ok(isRecord(resultJson));
  assert.equal(resultJson.executionStatus, "passed");
  assert.equal(resultJson.evidenceStatus, "complete-per-page");
}, 60_000);

test("record writes real unverified/failed outcome in result.json when navigation fails and honors artifactsDir", async () => {
  const root = await setupFixtureRoot("ui-verify-record-fail-");
  await writeJSON(path.join(root, "ui-verify.json"), {
    artifactsDir: "custom-runs",
  });
  const closedPort = await freePort();
  const out = await command(
    [
      process.execPath,
      "run",
      cliPath,
      "record",
      "--url",
      `http://127.0.0.1:${closedPort}/`,
      "--root",
      root,
      "--headless",
    ],
    { cwd: root, allowFailure: true },
  );
  assert.equal(out.code, 2);
  assert.match(out.stdout, /^ERROR /m);
  assert.equal(out.stdout.trimEnd().split("\n").at(-1), "RESULT undecidable");

  const runs = await fs.readdir(path.join(root, "custom-runs"));
  assert.equal(runs.length, 1);
  const runId = runs[0];
  assert.ok(runId);
  const resultJson: unknown = await readJSON(path.join(root, "custom-runs", runId, "result.json"));
  assert.ok(isRecord(resultJson));
  assert.equal(resultJson.executionStatus, "unverified");
  assert.equal(resultJson.evidenceStatus, "incomplete");
  assert.ok(Array.isArray(resultJson.cases) && isRecord(resultJson.cases[0]));
  assert.equal(resultJson.cases[0].outcome, "failed");
}, 60_000);

test("page sink rejection sets deliveryError, stops sending, and marks bundle status error", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-stream-err-"));
  cleanups.push(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const bundleDir = path.join(tempRoot, "bundle");

  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end('<!doctype html><html><body><input id="field" type="text"></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  cleanups.push(() => context.close());

  const capture = await attachCapture(context, {
    bundleDir,
    caseId: "STREAM-ERR",
    runId: "stream-err-run",
    head: "head123",
  });

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${address.port}/`);
  await page.evaluate(() => {
    window.__uiVerifyReplayBatch = () => Promise.reject(new Error("transport failed"));
  });
  const stopResult = await page.evaluate(() => window.uiVerifyReplay?.stop());
  assert.ok(stopResult);
  assert.equal(stopResult.truncated, true);
  assert.match(stopResult.deliveryError ?? "", /transport failed/);

  const meta = await capture.stop();
  assert.equal(meta.status, "error");
  assert.ok(meta.captureErrors?.some((e) => e.includes("transport failed")));
}, 60_000);

test("SIGINT during check removes temporary overlay config, writes result.json, and prints RESULT interrupted once", async () => {
  const root = await setupFixtureRoot("ui-verify-check-sigint-");
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { test } from "@aashishsingla567/ui-verify/playwright";

test("slow test interrupted by SIGINT", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(30_000);
});
`,
  );

  const child = spawn(process.execPath, ["run", cliPath, "check"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const overlayPattern = /^\.ui-verify-.*\.config\.ts$/;
  let sawOverlay = false;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, `check exited early: ${stdout}\n${stderr}`);
    const entries = await fs.readdir(root);
    if (entries.some((name) => overlayPattern.test(name))) {
      sawOverlay = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(sawOverlay, true, `overlay config never appeared in ${root}\n${stdout}\n${stderr}`);

  child.kill("SIGINT");
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 2, `expected exit 2, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);

  const remainingOverlays = (await fs.readdir(root)).filter((name) => overlayPattern.test(name));
  assert.deepEqual(remainingOverlays, []);
  assert.equal(
    (stdout.match(/^RESULT interrupted$/gm) ?? []).length,
    1,
    `expected RESULT interrupted exactly once in:\n${stdout}`,
  );

  const runs = await fs.readdir(path.join(root, ".ui-verify/runs"));
  assert.equal(runs.length, 1);
  const runId = runs[0];
  assert.ok(runId);
  const resultJson: unknown = await readJSON(path.join(root, ".ui-verify/runs", runId, "result.json"));
  assert.ok(isRecord(resultJson));
  assert.equal(resultJson.executionStatus, "unverified");
}, 60_000);

test("record ignores a duplicate SIGINT during finalization and still exits cleanly", async () => {
  const root = await setupFixtureRoot("ui-verify-record-double-sigint-");
  let pageReady = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/ready") {
      pageReady = true;
      res.setHeader("content-type", "text/plain");
      res.end("ok");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end('<!doctype html><html><body><h1>Record Target</h1><script>fetch("/ready");</script></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const child = spawn(
    process.execPath,
    ["run", cliPath, "record", "--url", `http://127.0.0.1:${address.port}/`, "--root", root, "--headless"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  cleanups.push(() => {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 20_000;
  while (!pageReady && Date.now() < deadline) {
    assert.equal(child.exitCode, null, `record exited early: ${stdout}\n${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(pageReady, true);
  await new Promise((r) => setTimeout(r, 200));

  child.kill("SIGINT");
  await new Promise((r) => setTimeout(r, 15));
  child.kill("SIGINT");

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 0, `expected exit 0, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);
  assert.match(stdout, /^RESULT recorded:/m);
}, 60_000);

test("check prints only one ERROR line when the cap timer fires", async () => {
  const root = await setupFixtureRoot("ui-verify-check-cap-");
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { test } from "@aashishsingla567/ui-verify/playwright";

test("slow test exceeds cap", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(30_000);
});
`,
  );
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><html><body><h1>Slow Target</h1></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const result = await runCheck({
    root,
    explicitUrl: `http://127.0.0.1:${address.port}`,
    capMs: 1200,
  });
  assert.equal(result.exitCode, 2);
  const errorLines = result.lines.filter((line) => line.startsWith("ERROR "));
  assert.equal(errorLines.length, 1, `expected 1 ERROR line, got:\n${result.text}`);
  assert.match(errorLines[0] ?? "", /^ERROR Timed out after /);
  assert.equal(result.text.includes("Playwright runner exited with SIGTERM"), false);
}, 60_000);

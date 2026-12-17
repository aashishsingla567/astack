import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { openBundleWriter, readBundleAsRecording, readBundleMeta } from "../../src/bundle.ts";
import { command, readJSON, writeJSON } from "../../src/core.ts";
import { observeReplay } from "../../src/replay.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { isRecord } from "../../src/schema.ts";
import type { RrwebEvent } from "../../src/types.ts";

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
  const writer = await openBundleWriter(bundleDir, {
    caseId: "STREAM-1",
    runId: "stream-run",
    source: "automated",
    testedCommit: "head123",
    recorderVersion: "2.2.0",
  });
  const trackedWriter = {
    dir: writer.dir,
    metaPath: writer.metaPath,
    meta: () => writer.meta(),
    fail: (message: string, atMs?: number) => writer.fail(message, atMs),
    finalize: (opts?: Parameters<typeof writer.finalize>[0]) => writer.finalize(opts),
    async appendBatch(batch: Parameters<typeof writer.appendBatch>[0]) {
      delivered.push({
        count: batch.count ?? 0,
        bytes: Buffer.byteLength(batch.ndjson, "utf8"),
        final: Boolean(batch.final),
        ts: Date.now(),
        firstTs: batch.firstTs,
        lastTs: batch.lastTs,
        ndjson: batch.ndjson,
        hasSnapshot: batch.hasSnapshot,
        hasEnd: batch.hasEnd,
      });
      return writer.appendBatch(batch);
    },
  };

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

  const finish = await observeReplay(
    context,
    { title: "[STREAM-1] batching and nav tail" },
    { provider: "rrweb" },
    { bundle: trackedWriter, runId: "stream-run", head: "head123" },
  );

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
  // Measure from the batch's first event (when the 100ms flush timer started), not typing start.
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

  await finish();
  const finalizedMeta = await writer.finalize();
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

test("cli run exits 2 and writes truncated bundle meta when compressed budget is exceeded", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-cli-trunc-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });
  await fs.symlink(
    path.join(packageDir, "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );

  const noise = randomBytes(180_000).toString("base64");
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { test as base, expect } from "@playwright/test";

const captureModule = await import(process.env.UI_VERIFY_CAPTURE_MODULE ?? ${JSON.stringify(path.join(packageDir, "src/capture.ts"))});
const test = captureModule.withEvidence(base);

test("[OVERFLOW-1] overflow compressed ceiling", async ({ evidence }) => {
  const page = await evidence.page();
  await page.goto("/");
  await page.evaluate((payload) => {
    const div = document.createElement("div");
    div.textContent = payload;
    document.body.appendChild(div);
  }, ${JSON.stringify(noise)});
  await page.waitForTimeout(300);
  await expect(page.getByRole("heading")).toBeVisible();
  await evidence.stop(page);
});
`,
  );
  await writeJSON(path.join(root, "manifest.json"), {
    version: 1,
    cases: [
      {
        id: "OVERFLOW-1",
        file: "tests/form.spec.ts",
        requirement: "Verify compressed byte ceiling stops capture cleanly",
        expected: "Exceeds 100KB ceiling and sets truncated meta",
        evidence: "page-video",
      },
    ],
    helpers: ["server.ts"],
  });

  const profilePath = path.join(root, "ui-verify.project.json");
  const profileRaw: unknown = await readJSON(profilePath);
  assert.ok(isRecord(profileRaw));
  await writeJSON(profilePath, {
    ...profileRaw,
    runCommand: [
      "node",
      path.join(packageDir, "node_modules/@playwright/test/cli.js"),
      "test",
      "--config",
      "{OVERLAY}",
    ],
    replay: { provider: "rrweb", maxBytes: 100_000 },
  });

  const contractPath = path.join(root, ".ui-verify/contract.json");
  const frozen = await command(
    [
      process.execPath,
      "run",
      cliPath,
      "freeze",
      "--profile",
      profilePath,
      "--manifest",
      path.join(root, "manifest.json"),
      "--out",
      contractPath,
    ],
    { cwd: root },
  );
  assert.equal(frozen.code, 0);

  const runOut = await command(
    [process.execPath, "run", cliPath, "run", "--contract", contractPath],
    { cwd: root, allowFailure: true },
  );
  const summary: unknown = JSON.parse(runOut.stdout);
  const runDir = isRecord(summary) && typeof summary.runDir === "string" ? summary.runDir : "";
  const processLog = runDir
    ? await fs.readFile(path.join(runDir, "result.json"), "utf8").catch(() => "")
    : "";
  assert.equal(
    runOut.code,
    2,
    `expected exit code 2 on truncated bundle, got ${runOut.code}: ${runOut.stderr}\n${runOut.stdout}\n${processLog}`,
  );
  assert.ok(runDir);
  const resultJson: unknown = await readJSON(path.join(runDir, "result.json"));
  assert.ok(isRecord(resultJson) && Array.isArray(resultJson.cases));
  assert.equal(resultJson.truncated, true);
  const firstCase = resultJson.cases[0];
  assert.ok(isRecord(firstCase) && isRecord(firstCase.replay));
  assert.equal(firstCase.replay.status, "truncated");
  assert.equal(typeof firstCase.replay.atMs, "number");

  const caseMeta = await readBundleMeta(path.join(runDir, "cases/OVERFLOW-1"));
  assert.equal(caseMeta.status, "truncated");
  assert.equal(typeof caseMeta.atMs, "number");
}, 60_000);

test("examples/fixture captures all cases including POPUP-OPEN via replay-only capture and packages review.mp4", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-fixture-e2e-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });
  const specPath = path.join(root, "tests/form.spec.ts");
  const originalSpec = await fs.readFile(specPath, "utf8");
  await fs.writeFile(
    specPath,
    originalSpec
      .replace('import type { withEvidence as WithEvidenceFn } from "../../../src/capture.ts";\n', "")
      .replace('process.env.UI_VERIFY_CAPTURE_MODULE ?? "../../../src/capture.ts"', 'process.env.UI_VERIFY_CAPTURE_MODULE ?? ""')
      .replace(
        "value is { withEvidence: typeof WithEvidenceFn }",
        "value is { withEvidence: (b: typeof base) => typeof base }",
      ),
  );
  await fs.symlink(
    path.join(packageDir, "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );

  const profilePath = path.join(root, "ui-verify.project.json");
  const profileRaw: unknown = await readJSON(profilePath);
  assert.ok(isRecord(profileRaw));
  assert.equal("nativeVideo" in profileRaw, false);
  await writeJSON(profilePath, {
    ...profileRaw,
    runCommand: [
      "node",
      path.join(packageDir, "node_modules/@playwright/test/cli.js"),
      "test",
      "--config",
      "{OVERLAY}",
    ],
  });

  const contractPath = path.join(root, ".ui-verify/contract.json");
  const frozen = await command(
    [
      process.execPath,
      "run",
      cliPath,
      "freeze",
      "--profile",
      profilePath,
      "--manifest",
      path.join(root, "manifest.json"),
      "--out",
      contractPath,
    ],
    { cwd: root },
  );
  assert.equal(frozen.code, 0);

  const runOut = await command(
    [process.execPath, "run", cliPath, "run", "--contract", contractPath],
    { cwd: root, allowFailure: true },
  );
  const summary: unknown = JSON.parse(runOut.stdout);
  assert.ok(isRecord(summary) && typeof summary.runDir === "string");
  const resultJson: unknown = await readJSON(path.join(summary.runDir, "result.json"));
  assert.equal(
    runOut.code,
    0,
    `expected exit 0 on fixture run, got ${runOut.code}: ${runOut.stderr}\n${runOut.stdout}\n${JSON.stringify(resultJson, null, 2)}`,
  );
  assert.ok(isRecord(resultJson) && Array.isArray(resultJson.cases));
  assert.equal(
    resultJson.evidenceStatus,
    "complete-per-page",
    JSON.stringify(resultJson.cases, null, 2),
  );
  assert.deepEqual(resultJson.counts, {
    passed: 4,
    failed: 0,
    blocked: 0,
    skipped: 0,
    cancelled: 0,
    unverified: 0,
  });
  const popupCase = resultJson.cases.find((c) => isRecord(c) && c.id === "POPUP-OPEN");
  assert.ok(popupCase && isRecord(popupCase) && isRecord(popupCase.replay));
  assert.equal(popupCase.outcome, "passed");
  assert.equal(popupCase.replay.status, "recorded");
  assert.ok(typeof popupCase.replay.documents === "number" && popupCase.replay.documents >= 2);
  const popupMeta = await readBundleMeta(path.join(summary.runDir, "cases/POPUP-OPEN"));
  assert.equal(popupMeta.status, "recorded");

  const pkgOut = await command(
    [process.execPath, "run", cliPath, "package", "--run", summary.runDir],
    { cwd: root },
  );
  assert.equal(pkgOut.code, 0);
  const reviewJson: unknown = await readJSON(path.join(summary.runDir, "review.json"));
  assert.ok(isRecord(reviewJson));
  assert.equal(reviewJson.source, "rrweb-replay");
  await fs.access(path.join(summary.runDir, "review.mp4"));
}, 90_000);

test("page sink rejection sets deliveryError, stops sending, and marks bundle status error", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-stream-err-"));
  cleanups.push(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const bundleDir = path.join(tempRoot, "bundle");
  const writer = await openBundleWriter(bundleDir, {
    caseId: "STREAM-ERR",
    runId: "stream-err-run",
    source: "automated",
    testedCommit: "head123",
    recorderVersion: "2.2.0",
  });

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

  const finish = await observeReplay(
    context,
    { title: "[STREAM-ERR] page catch" },
    { provider: "rrweb" },
    { bundle: writer, runId: "stream-err-run", head: "head123" },
  );

  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${address.port}/`);
  await page.evaluate(() => {
    window.__uiVerifyReplayBatch = () => Promise.reject(new Error("transport failed"));
  });
  const stopResult = await page.evaluate(() => window.uiVerifyReplay?.stop());
  assert.ok(stopResult);
  assert.equal(stopResult.truncated, true);
  assert.match(stopResult.deliveryError ?? "", /transport failed/);

  const rec = await finish();
  const meta = await writer.finalize();
  assert.equal(rec.truncated, true);
  assert.equal(meta.status, "error");
  assert.ok(meta.captureErrors?.some((e) => e.includes("transport failed")));
}, 60_000);

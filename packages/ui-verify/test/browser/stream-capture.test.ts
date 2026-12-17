import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { openBundleWriter, readBundleAsRecording, readBundleMeta } from "../../src/bundle.ts";
import { command, readJSON, writeJSON } from "../../src/proc.ts";
import { observeReplay } from "../../src/replay.ts";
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

test("examples/fixture check prints PASS lines and RESULT, writes bundles and verdicts.jsonl, and encodes video", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-fixture-check-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });
  await fs.symlink(
    path.join(packageDir, "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );
  const specPath = path.join(root, "tests/form.spec.ts");
  const originalSpec = await fs.readFile(specPath, "utf8");
  await fs.writeFile(
    specPath,
    originalSpec.replace(
      "@aashishsingla567/ui-verify/playwright",
      path.join(packageDir, "src/capture/fixture.ts"),
    ),
  );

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

  const videoOut = await command([process.execPath, "run", cliPath, "video", runDir], {
    cwd: root,
  });
  assert.equal(videoOut.code, 0);
  assert.match(videoOut.stdout, /^FILE .*review\.mp4$/m);
  assert.equal(videoOut.stdout.trimEnd().split("\n").at(-1), "RESULT 1 video encoded");
  await fs.access(path.join(runDir, "review.mp4"));
}, 90_000);

test("cli check reports FAIL with Named things here and exits 1 on locator failure", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-fixture-fail-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(fixtureDir, root, { recursive: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });
  await fs.symlink(
    path.join(packageDir, "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );
  await fs.writeFile(
    path.join(root, "tests/form.spec.ts"),
    `import { expect, test } from ${JSON.stringify(path.join(packageDir, "src/capture/fixture.ts"))};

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
}, 60_000);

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

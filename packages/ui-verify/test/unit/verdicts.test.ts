import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openBundleWriter } from "../../src/bundle.ts";
import {
  buildResultPayload,
  createInterruptibleResultSaver,
  renderCheckVerdicts,
  summarizeCheckCases,
  type CheckBundleInfo,
} from "../../src/check.ts";
import { writeJSON } from "../../src/fsutil.ts";
import { readJSON } from "../../src/proc.ts";
import type { VerdictRecord } from "../../src/schemas.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("verdict printer formats PASS, FAIL, SKIP, RUN, RESULT and exits 0 on all-pass", () => {
  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "form-save-11111111",
      testId: "t1",
      titlePath: ["", "chromium", "form.spec.ts", "saves the amount"],
      title: "form > saves the amount",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 2100,
      bundlePath: "/repo/.ui-verify/runs/run-1/cases/form-save-11111111",
    },
  ];
  const bundles = new Map<string, CheckBundleInfo>([
    [
      "form-save-11111111",
      { status: "recorded", bytes: 42_000, captureErrors: [] },
    ],
  ]);

  const out = renderCheckVerdicts({
    records,
    bundles,
    runDirDisplay: ".ui-verify/runs/run-1",
  });
  assert.equal(out.exitCode, 0);
  const lines = out.text.split("\n");
  assert.equal(lines[0], "PASS form > saves the amount (2.1 s)");
  assert.match(lines[1] ?? "", /^RUN \.ui-verify\/runs\/run-1\s+1 case, 41 KB$/);
  assert.equal(lines.at(-1), "RESULT 1 passed");
});

test("verdict printer exits 1 on failed or skipped tests and strips ANSI/stack to <= 8 detail lines", () => {
  const longDetail = [
    "\x1b[31mexpected \"Amount must be positive\", got \"\"\x1b[39m",
    "    at /abs/path/form.spec.ts:12:5",
    "Line 2",
    "Line 3",
    "Line 4",
    "Line 5",
    "Line 6",
    "Line 7",
    "Line 8",
    "Line 9 omitted",
  ].join("\n");

  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "c1",
      testId: "t1",
      titlePath: ["", "chromium", "form.spec.ts", "rejects negative"],
      title: "form > rejects negative",
      status: "failed",
      expectedStatus: "passed",
      durationMs: 400,
      error: longDetail,
    },
    {
      kind: "test",
      caseId: "c2",
      testId: "t2",
      titlePath: ["", "chromium", "form.spec.ts", "skipped case"],
      title: "form > skipped case",
      status: "skipped",
      expectedStatus: "skipped",
      durationMs: 0,
    },
  ];

  const out = renderCheckVerdicts({
    records,
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-2",
  });
  assert.equal(out.exitCode, 1);
  assert.equal(out.text.includes("\x1b["), false);
  assert.equal(out.text.includes("at /abs/path"), false);
  assert.equal(out.text.includes("Line 9 omitted"), false);
  const failDetailLines = out.text
    .split("\n")
    .filter((line) => line.startsWith("    "));
  assert.ok(failDetailLines.length <= 8);
  assert.match(out.text, /^SKIP form > skipped case$/m);
  assert.equal(out.text.split("\n").at(-1), "RESULT 0 passed, 1 failed, 1 skipped");
});

test("verdict printer exits 2 when no tests, cap hit, runner error, or truncated bundle", () => {
  const noTests = renderCheckVerdicts({
    records: [],
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-3",
  });
  assert.equal(noTests.exitCode, 2);
  assert.match(noTests.text, /^ERROR no tests found/m);
  assert.match(noTests.text.split("\n").at(-1) ?? "", /^RESULT /);

  const capHit = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "c1",
        testId: "t1",
        titlePath: ["form.spec.ts", "ok"],
        title: "form > ok",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
      },
    ],
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-4",
    errors: ["stopped after 540s cap"],
  });
  assert.equal(capHit.exitCode, 2);
  assert.match(capHit.text, /^ERROR stopped after 540s cap/m);
  assert.match(capHit.text.split("\n").at(-1) ?? "", /^RESULT /);

  const truncated = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "c1",
        testId: "t1",
        titlePath: ["form.spec.ts", "ok"],
        title: "form > ok",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
      },
    ],
    bundles: new Map([
      ["c1", { status: "truncated", bytes: 1000, atMs: 2500, captureErrors: [] }],
    ]),
    runDirDisplay: ".ui-verify/runs/run-5",
  });
  assert.equal(truncated.exitCode, 2);
  assert.match(truncated.text, /^ERROR .*truncated/mi);
  assert.match(truncated.text.split("\n").at(-1) ?? "", /^RESULT /);
});

test("verdict printer reports duplicate case ids with clashing titles and exits 2", () => {
  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "SHARED-ID",
      testId: "t1",
      titlePath: ["", "chromium", "form.spec.ts", "first test"],
      title: "form > first test",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 100,
    },
    {
      kind: "test",
      caseId: "SHARED-ID",
      testId: "t2",
      titlePath: ["", "chromium", "form.spec.ts", "second test"],
      title: "form > second test",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 120,
    },
  ];
  const out = renderCheckVerdicts({
    records,
    bundles: new Map(),
    runDirDisplay: ".ui-verify/runs/run-dup",
  });
  assert.equal(out.exitCode, 2);
  assert.match(
    out.text,
    /^ERROR Duplicate case id "SHARED-ID" shared by: form > first test, form > second test$/m,
  );
  assert.match(out.text.split("\n").at(-1) ?? "", /^RESULT undecidable:/);
});

test("result.json maps truncated and error bundles to evidenceStatus incomplete", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-verdict-incomplete-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "run-1");
  const truncDir = path.join(runDir, "cases", "trunc-case");
  const errDir = path.join(runDir, "cases", "err-case");

  const truncWriter = await openBundleWriter(truncDir, {
    caseId: "trunc-case",
    runId: "run-1",
    source: "automated",
    maxBytes: 100_000,
  });
  await truncWriter.appendBatch({
    documentId: "10000000-0000-4000-8000-000000000001",
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 2, timestamp: 1000, data: {} }),
    count: 1,
    firstTs: 1000,
    lastTs: 1000,
    hasSnapshot: true,
    hasEnd: false,
  });
  const noise = randomBytes(150_000).toString("base64");
  const truncRes = await truncWriter.appendBatch({
    documentId: "10000000-0000-4000-8000-000000000001",
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 3, timestamp: 1500, data: { text: noise } }),
    count: 1,
    firstTs: 1500,
    lastTs: 1500,
    hasSnapshot: false,
    hasEnd: false,
  });
  assert.equal(truncRes.truncated, true);
  await truncWriter.finalize();

  const errWriter = await openBundleWriter(errDir, {
    caseId: "err-case",
    runId: "run-1",
    source: "automated",
  });
  await errWriter.fail("Simulated stream failure", 2000);
  await errWriter.finalize();

  const records: VerdictRecord[] = [
    {
      kind: "test",
      caseId: "trunc-case",
      testId: "t1",
      titlePath: ["spec.ts", "trunc case"],
      title: "spec > trunc case",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 100,
      bundlePath: truncDir,
    },
    {
      kind: "test",
      caseId: "err-case",
      testId: "t2",
      titlePath: ["spec.ts", "err case"],
      title: "spec > err case",
      status: "passed",
      expectedStatus: "passed",
      durationMs: 100,
      bundlePath: errDir,
    },
  ];

  const summarized = await summarizeCheckCases(records, runDir);
  assert.equal(summarized.errors.length, 0);
  assert.equal(summarized.cases[0]?.evidenceStatus, "incomplete");
  assert.equal(summarized.cases[0]?.replay?.status, "truncated");
  assert.equal(summarized.cases[1]?.evidenceStatus, "incomplete");
  assert.equal(summarized.cases[1]?.replay?.status, "error");

  const rendered = renderCheckVerdicts({
    records,
    bundles: summarized.bundles,
    runDirDisplay: ".ui-verify/runs/run-1",
  });
  assert.equal(rendered.exitCode, 2);

  const payload = buildResultPayload({
    runId: "run-1",
    runDir,
    root,
    startedAt: "2026-12-17T00:00:00.000Z",
    identity: { head: null, dirty: true, diffHash: null },
    testFiles: {},
    playwrightVersion: "1.60.0",
    rrwebVersion: "2.2.0",
    executionStatus: "unverified",
    counts: rendered.counts,
    cases: summarized.cases,
  });
  assert.equal(payload.evidenceStatus, "incomplete");
  assert.equal(payload.executionStatus, "unverified");
});

test("createInterruptibleResultSaver serializes late interrupt after in-flight final save and skips final save if interrupted first", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-check-saver-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const resultFile = path.join(root, "result.json");

  let releaseInFlight: (() => void) | undefined;
  const inFlightStarted = Promise.withResolvers<void>();
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  const writeOrder: string[] = [];

  const saver = createInterruptibleResultSaver<{ executionStatus: string }>(async (data) => {
    activeWrites++;
    maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
    writeOrder.push(`start:${data.executionStatus}`);
    if (data.executionStatus === "passed") {
      inFlightStarted.resolve();
      await new Promise<void>((resolve) => {
        releaseInFlight = resolve;
      });
    }
    await writeJSON(resultFile, data);
    writeOrder.push(`end:${data.executionStatus}`);
    activeWrites--;
  });

  const finalPromise = saver.saveFinal({ executionStatus: "passed" });
  await inFlightStarted.promise;

  // Late interrupt arrives while saveFinal is still in flight; it must wait and overwrite last.
  const interruptPromise = saver.saveInterrupted({ executionStatus: "unverified" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(writeOrder, ["start:passed"]);

  releaseInFlight?.();
  await Promise.all([finalPromise, interruptPromise]);

  assert.equal(maxConcurrentWrites, 1);
  assert.deepEqual(writeOrder, [
    "start:passed",
    "end:passed",
    "start:unverified",
    "end:unverified",
  ]);
  assert.deepEqual(await readJSON(resultFile), { executionStatus: "unverified" });

  // When interrupted before saveFinal starts, saveFinal must not overwrite the interrupted result.
  const beforeSaver = createInterruptibleResultSaver<{ executionStatus: string }>(async (data) => {
    await writeJSON(resultFile, data);
  });
  beforeSaver.markInterrupted();
  await beforeSaver.saveInterrupted({ executionStatus: "unverified" });
  await beforeSaver.saveFinal({ executionStatus: "passed" });
  assert.deepEqual(await readJSON(resultFile), { executionStatus: "unverified" });
});

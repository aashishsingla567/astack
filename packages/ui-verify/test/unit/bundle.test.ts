import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  bundleDigest,
  copyBundle,
  DEFAULT_BUNDLE_MAX_BYTES,
  openBundleWriter,
  readBundleAsRecording,
  readBundleMeta,
  readableTimelineFromBundle,
  streamBundleDocument,
  streamBundleDocumentFromMeta,
  streamBundleDocuments,
  writeBundleFromRecording,
} from "../../src/bundle.ts";
import { gzipSync } from "node:zlib";
import { readReplayReceipt, writeReplay } from "../../src/replay.ts";
import { reconcile, type ReconcileContract } from "../../src/reconcile.ts";
import { isRecord } from "../../src/schema.ts";
import type { TestAttempt } from "../../src/types.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("bundle writer streams >128 documents and >20,000 events into doc-<n>.jsonl.gz without artificial caps", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-uncapped-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const writer = await openBundleWriter(root, {
    caseId: "CASE-1",
    runId: "run-uncapped",
    source: "automated",
    testedCommit: "abc1234",
    recorderVersion: "2.2.0",
    maxBytes: DEFAULT_BUNDLE_MAX_BYTES,
  });

  // Document 1 gets 20,500 events across multiple incremental batches (> 20k previous cap).
  const doc1Id = "10000000-0000-4000-8000-000000000001";
  const doc1Count = 20_500;
  await writer.appendBatch({
    documentId: doc1Id,
    pageId: "context-1-page-1",
    url: "https://fixture.test/doc/1",
    ndjson: JSON.stringify({ type: 2, timestamp: 1000, data: {} }),
    count: 1,
    firstTs: 1000,
    lastTs: 1000,
    hasSnapshot: true,
    hasEnd: false,
  });
  for (let start = 1; start < doc1Count; start += 500) {
    const lines: string[] = [];
    const end = Math.min(doc1Count, start + 500);
    for (let i = start; i < end; i++) {
      lines.push(JSON.stringify({ type: 3, timestamp: 1000 + i, data: { source: 1, i } }));
    }
    const res = await writer.appendBatch({
      documentId: doc1Id,
      url: "https://fixture.test/doc/1",
      ndjson: lines.join("\n"),
      count: end - start,
      firstTs: 1000 + start,
      lastTs: 1000 + end - 1,
      hasSnapshot: false,
      hasEnd: false,
    });
    assert.equal(res.truncated, false);
  }
  await writer.appendBatch({
    documentId: doc1Id,
    url: "https://fixture.test/doc/1",
    ndjson: JSON.stringify({
      type: 5,
      timestamp: 1000 + doc1Count,
      data: { tag: "ui-verify", payload: { kind: "end" } },
    }),
    count: 1,
    firstTs: 1000 + doc1Count,
    lastTs: 1000 + doc1Count,
    hasSnapshot: false,
    hasEnd: true,
    final: true,
  });

  // Add 134 more documents (135 total > 128 previous document cap).
  const totalDocs = 135;
  for (let n = 2; n <= totalDocs; n++) {
    const docId = `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    await writer.appendBatch({
      documentId: docId,
      pageId: "context-1-page-1",
      url: `https://fixture.test/doc/${n}?token=raw`,
      ndjson: [
        JSON.stringify({ type: 2, timestamp: n * 100, data: {} }),
        JSON.stringify({
          type: 5,
          timestamp: n * 100 + 5,
          data: {
            tag: "ui-verify",
            payload: { kind: "navigation", url: `https://fixture.test/doc/${n}?token=raw` },
          },
        }),
        JSON.stringify({
          type: 5,
          timestamp: n * 100 + 10,
          data: { tag: "ui-verify", payload: { kind: "end" } },
        }),
      ].join("\n"),
      count: 3,
      firstTs: n * 100,
      lastTs: n * 100 + 10,
      hasSnapshot: true,
      hasEnd: true,
      final: true,
    });
  }

  const meta = await writer.finalize();
  assert.equal(meta.status, "recorded");
  assert.equal(meta.documents.length, totalDocs);
  assert.equal(meta.documents[0]?.events, doc1Count + 1);
  assert.equal(meta.documents[134]?.url, "https://fixture.test/doc/135?token=raw");

  const metaOnDisk = await readBundleMeta(root);
  assert.equal(metaOnDisk.documents.length, totalDocs);

  let streamedDoc1 = 0;
  for await (const _event of streamBundleDocument(root, 1)) {
    streamedDoc1++;
  }
  assert.equal(streamedDoc1, doc1Count + 1);

  let docCount = 0;
  let totalEvents = 0;
  for await (const entry of streamBundleDocuments(root)) {
    docCount++;
    for await (const _event of entry.events) {
      totalEvents++;
    }
  }
  assert.equal(docCount, totalDocs);
  assert.equal(totalEvents, doc1Count + 1 + (totalDocs - 1) * 3);

  const rec = await readBundleAsRecording(root);
  assert.equal(rec.documents.length, totalDocs);
  assert.equal(rec.documents[0]?.events.length, doc1Count + 1);
  assert.equal(rec.documents[134]?.url, "https://fixture.test/doc/135?token=raw");

  const timeline = await readableTimelineFromBundle(root);
  assert.match(timeline, /https:\/\/fixture\.test\/doc\/135\?token=raw/);
});

test("bundle writer truncates on compressed byte budget, writes truncated meta, and reconciles as truncated", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-trunc-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const caseBundle = path.join(root, "source-bundle");
  const writer = await openBundleWriter(caseBundle, {
    caseId: "CASE-1",
    runId: "run-trunc",
    source: "automated",
    testedCommit: "abc1234",
    recorderVersion: "2.2.0",
    maxBytes: 120_000,
  });

  const docId = "30000000-0000-4000-8000-000000000001";
  const first = await writer.appendBatch({
    documentId: docId,
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 2, timestamp: 1000, data: {} }),
    count: 1,
    firstTs: 1000,
    lastTs: 1000,
    hasSnapshot: true,
    hasEnd: false,
  });
  assert.equal(first.truncated, false);

  const chunkA = randomBytes(70_000).toString("base64");
  const resA = await writer.appendBatch({
    documentId: docId,
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 3, timestamp: 2000, data: { text: chunkA } }),
    count: 1,
    firstTs: 2000,
    lastTs: 2000,
    hasSnapshot: false,
    hasEnd: false,
  });
  assert.equal(resA.truncated, false);

  const chunkB = randomBytes(90_000).toString("base64");
  const resB = await writer.appendBatch({
    documentId: docId,
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 3, timestamp: 3500, data: { text: chunkB } }),
    count: 1,
    firstTs: 3500,
    lastTs: 3500,
    hasSnapshot: false,
    hasEnd: false,
  });
  assert.deepEqual(resB, { truncated: true, atMs: 3500 });

  const after = await writer.appendBatch({
    documentId: docId,
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 3, timestamp: 4500, data: { text: "must-drop" } }),
    count: 1,
    firstTs: 4500,
    lastTs: 4500,
    hasSnapshot: false,
    hasEnd: false,
  });
  assert.deepEqual(after, { truncated: true, atMs: 3500 });

  const finalized = await writer.finalize();
  assert.equal(finalized.status, "truncated");
  assert.equal(finalized.atMs, 3500);

  const rec = await readBundleAsRecording(caseBundle);
  assert.equal(rec.truncated, true);
  assert.equal(rec.documents[0]?.events.some((e) => e.timestamp === 4500), false);

  const runRoot = path.join(root, "run");
  await fs.mkdir(runRoot, { recursive: true });
  const stagedSource = path.join(runRoot, "pw-output", "replay-bundle");
  await fs.cp(caseBundle, stagedSource, { recursive: true });

  const contract: ReconcileContract = {
    root: runRoot,
    profile: { replay: { provider: "rrweb" } },
    manifest: {
      cases: [{ id: "CASE-1", file: "spec.mjs", evidence: "page-video", minimumVideos: 1 }],
    },
  };
  const attempt: TestAttempt = {
    id: "CASE-1",
    file: path.join(runRoot, "spec.mjs"),
    status: "passed",
    expectedStatus: "passed",
    assertions: 1,
    attachments: [
      {
        name: "rrweb-replay",
        path: path.join(stagedSource, "meta.json"),
        contentType: "application/json",
      },
    ],
  };
  const reconciled = await reconcile(contract, { status: "passed", tests: [attempt] }, runRoot, {
    runId: "run-trunc",
  });
  assert.equal(reconciled.truncated, true);
  assert.equal(reconciled.cases[0]?.replay?.status, "truncated");
  assert.equal(reconciled.cases[0]?.replay?.atMs, 3500);
  assert.equal(reconciled.cases[0]?.evidenceStatus, "incomplete");
  assert.match(reconciled.cases[0]?.reasons.join(" ") ?? "", /Compressed capture budget exceeded/);
});

test("bundle writer catches stream errors without uncaught exceptions and reconcile rejects error bundles", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-err-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const caseBundle = path.join(root, "source-bundle");
  const writer = await openBundleWriter(caseBundle, {
    caseId: "CASE-ERR",
    runId: "run-err",
    source: "automated",
    testedCommit: "abc1234",
    recorderVersion: "2.2.0",
  });

  await writer.appendBatch({
    documentId: "40000000-0000-4000-8000-000000000001",
    url: "https://fixture.test/1",
    ndjson: JSON.stringify({ type: 2, timestamp: 1000, data: {} }),
    count: 1,
    firstTs: 1000,
    lastTs: 1000,
    hasSnapshot: true,
    hasEnd: false,
  });

  // Delete the bundle directory mid-case so opening doc-2 emits an ENOENT error on `out`.
  await fs.rm(caseBundle, { recursive: true, force: true });
  await assert.rejects(
    writer.appendBatch({
      documentId: "40000000-0000-4000-8000-000000000002",
      url: "https://fixture.test/2",
      ndjson: JSON.stringify({ type: 2, timestamp: 2000, data: {} }),
      count: 1,
      firstTs: 2000,
      lastTs: 2000,
      hasSnapshot: true,
      hasEnd: false,
    }),
    /ENOENT/,
  );
  const thirdBatchOutcome = await writer.appendBatch({
    documentId: "40000000-0000-4000-8000-000000000002",
    url: "https://fixture.test/2",
    ndjson: JSON.stringify({ type: 2, timestamp: 3000, data: {} }),
    count: 1,
    firstTs: 3000,
    lastTs: 3000,
    hasSnapshot: true,
    hasEnd: false,
  });
  assert.equal(thirdBatchOutcome.truncated, true);
  assert.equal(typeof thirdBatchOutcome.atMs, "number");

  const finalized = await writer.finalize();
  assert.equal(finalized.status, "error");
  assert.ok(finalized.captureErrors && finalized.captureErrors.length >= 1);

  const runRoot = path.join(root, "run");
  await fs.mkdir(runRoot, { recursive: true });
  const stagedSource = path.join(runRoot, "pw-output", "replay-bundle");
  await fs.mkdir(stagedSource, { recursive: true });
  const errMetaDir = path.join(root, "err-meta-only");
  const errWriter = await openBundleWriter(errMetaDir, {
    caseId: "CASE-ERR",
    runId: "run-err",
    source: "automated",
  });
  await errWriter.appendBatch({
    documentId: "40000000-0000-4000-8000-000000000003",
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 2, timestamp: 1000, data: {} }),
    count: 1,
    firstTs: 1000,
    lastTs: 1000,
    hasSnapshot: true,
    hasEnd: true,
    final: true,
  });
  await errWriter.fail("Simulated sink write failure", 1234);
  const errMeta = await errWriter.finalize();
  assert.equal(errMeta.status, "error");
  assert.deepEqual(errMeta.captureErrors, ["Simulated sink write failure"]);
  await fs.cp(errMetaDir, stagedSource, { recursive: true });

  const contract: ReconcileContract = {
    root: runRoot,
    profile: { replay: { provider: "rrweb" } },
    manifest: {
      cases: [{ id: "CASE-ERR", file: "spec.mjs", evidence: "page-video", minimumVideos: 1 }],
    },
  };
  const attempt: TestAttempt = {
    id: "CASE-ERR",
    file: path.join(runRoot, "spec.mjs"),
    status: "passed",
    expectedStatus: "passed",
    assertions: 1,
    attachments: [
      {
        name: "rrweb-replay",
        path: path.join(stagedSource, "meta.json"),
        contentType: "application/json",
      },
    ],
  };
  const reconciled = await reconcile(contract, { status: "passed", tests: [attempt] }, runRoot, {
    runId: "run-err",
  });
  assert.equal(reconciled.captureError, true);
  assert.equal(reconciled.cases[0]?.replay?.status, "error");
  assert.equal(reconciled.cases[0]?.evidenceStatus, "incomplete");
  assert.match(reconciled.cases[0]?.reasons.join(" ") ?? "", /Capture error: Simulated sink write failure/);
});

test("bundle records per-document sha256 on stream close and rejects tampered documents or missing digests", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-digest-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "bundle");
  const meta = await writeBundleFromRecording(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      runId: "run-digest",
      caseId: "CASE-DIG",
      source: "automated",
      documents: [
        {
          documentId: "50000000-0000-4000-8000-000000000001",
          url: "https://fixture.test/",
          events: [
            { type: 2, timestamp: 1000, data: {} },
            { type: 5, timestamp: 1100, data: { tag: "ui-verify", payload: { kind: "end" } } },
          ],
        },
      ],
    },
    bundleDir,
    { caseId: "CASE-DIG" },
  );
  const docSha = meta.documents[0]?.sha256;
  assert.ok(typeof docSha === "string" && /^[a-f0-9]{64}$/.test(docSha));

  // Tamper with doc-1.jsonl.gz while keeping valid gzipped rrweb JSONL and untouched meta.json.
  const tamperedLine = JSON.stringify({ type: 2, timestamp: 9999, data: {} }) + "\n";
  await fs.writeFile(path.join(bundleDir, "doc-1.jsonl.gz"), gzipSync(tamperedLine));

  await assert.rejects(readBundleAsRecording(bundleDir), /Replay changed after recording/);
  await assert.rejects(readableTimelineFromBundle(bundleDir), /Replay changed after recording/);
  await assert.rejects(
    copyBundle(bundleDir, path.join(root, "copied")),
    /Replay changed after recording/,
  );
  await assert.rejects(
    (async () => {
      for await (const _ev of streamBundleDocument(bundleDir, 1)) {
        /* drain stream to verify trailing digest */
      }
    })(),
    /Replay changed after recording/,
  );

  // Removing sha256 from a finalized bundle meta also fails loudly.
  const rawMeta: unknown = JSON.parse(await fs.readFile(path.join(bundleDir, "meta.json"), "utf8"));
  assert.ok(isRecord(rawMeta) && Array.isArray(rawMeta.documents) && isRecord(rawMeta.documents[0]));
  Reflect.deleteProperty(rawMeta.documents[0], "sha256");
  await fs.writeFile(path.join(bundleDir, "meta.json"), JSON.stringify(rawMeta));
  await assert.rejects(readBundleAsRecording(bundleDir), /missing sha256/);

  // writeReplay binds the inline HTML player to meta + document digests.
  const reportDir = path.join(root, "report");
  await writeReplay(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      runId: "run-digest",
      caseId: "CASE-DIG",
      source: "manual",
      documents: [
        {
          documentId: "50000000-0000-4000-8000-000000000001",
          url: "https://fixture.test/",
          events: [
            { type: 2, timestamp: 1000, data: {} },
            { type: 5, timestamp: 1100, data: { tag: "ui-verify", payload: { kind: "end" } } },
          ],
        },
      ],
    },
    reportDir,
  );
  const reportMetaBytes = await fs.readFile(path.join(reportDir, "meta.json"));
  const reportMeta = await readBundleMeta(reportDir);
  const playerHtml = await fs.readFile(path.join(reportDir, "replay.html"), "utf8");
  assert.ok(playerHtml.includes(`<!-- ui-verify:bundle:${bundleDigest(reportMetaBytes, reportMeta)} -->`));

  // readReplayReceipt rejects a tampered doc even when receipt path is valid.
  const stageRoot = path.join(root, "stage");
  const stagedBundle = path.join(stageRoot, "pw-bundle");
  await writeBundleFromRecording(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      runId: "run-stage",
      caseId: "CASE-STAGE",
      source: "automated",
      documents: [
        {
          documentId: "50000000-0000-4000-8000-000000000002",
          url: "https://fixture.test/",
          events: [
            { type: 2, timestamp: 1000, data: {} },
            { type: 5, timestamp: 1100, data: { tag: "ui-verify", payload: { kind: "end" } } },
          ],
        },
      ],
    },
    stagedBundle,
    { caseId: "CASE-STAGE" },
  );
  await fs.writeFile(path.join(stagedBundle, "doc-1.jsonl.gz"), gzipSync(tamperedLine));
  await assert.rejects(
    readReplayReceipt({ path: path.join(stagedBundle, "meta.json") }, stageRoot, {
      runId: "run-stage",
      caseId: "CASE-STAGE",
    }),
    /Replay changed after recording/,
  );
});

test("streamBundleDocumentFromMeta enforces digests against verified meta and page truncation avoids fake budget timestamps", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-meta-trunc-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const bundleDir = path.join(root, "bundle");
  const writer = await openBundleWriter(bundleDir, {
    caseId: "CASE-PAGE-TRUNC",
    runId: "run-page-trunc",
    source: "automated",
    recorderVersion: "2.2.0",
  });
  await writer.appendBatch({
    documentId: "60000000-0000-4000-8000-000000000001",
    url: "https://fixture.test/",
    ndjson: JSON.stringify({ type: 2, timestamp: 1234, data: {} }),
    count: 1,
    firstTs: 1234,
    lastTs: 1234,
    hasSnapshot: true,
    hasEnd: false,
  });
  const finalized = await writer.finalize({ truncated: true });
  assert.equal(finalized.status, "truncated");
  assert.equal(finalized.atMs, undefined);

  const streamed: number[] = [];
  for await (const ev of streamBundleDocumentFromMeta(bundleDir, finalized, 1)) {
    streamed.push(ev.timestamp);
  }
  assert.deepEqual(streamed, [1234]);

  const doc = finalized.documents[0];
  assert.ok(doc);
  const missingShaMeta = {
    ...finalized,
    documents: [{ ...doc, sha256: undefined }],
  };
  await assert.rejects(
    (async () => {
      for await (const _ev of streamBundleDocumentFromMeta(bundleDir, missingShaMeta, 1)) {
        /* drain */
      }
    })(),
    /missing sha256/,
  );

  const runRoot = path.join(root, "run");
  await fs.mkdir(runRoot, { recursive: true });
  const stagedSource = path.join(runRoot, "pw-output", "replay-bundle");
  await fs.cp(bundleDir, stagedSource, { recursive: true });
  const receipt = await readReplayReceipt({ path: path.join(stagedSource, "meta.json") }, runRoot, {
    runId: "run-page-trunc",
    caseId: "CASE-PAGE-TRUNC",
  });
  assert.equal(receipt.status, "truncated");
  assert.equal(receipt.atMs, undefined);
  assert.equal(receipt.reason, "Capture truncated");
});

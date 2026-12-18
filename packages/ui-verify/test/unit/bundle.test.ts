import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  bundleBlobsDir,
  bundleDigest,
  bundleHarPath,
  copyBundle,
  DEFAULT_BUNDLE_MAX_BYTES,
  openBundleWriter,
  readBundleAsRecording,
  readBundleBlobs,
  readBundleHar,
  readBundleMeta,
  readHarContentBuffer,
  readableTimelineFromBundle,
  streamBundleDocument,
  streamBundleDocumentFromMeta,
  streamBundleDocuments,
  writeBundleFromRecording,
} from "../../src/bundle.ts";
import { renderCheckVerdicts, type CheckBundleInfo } from "../../src/check.ts";
import { isRecord } from "../../src/util.ts";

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

test("bundle writer truncates on compressed byte budget, writes truncated meta, and verdict renders exit 2", async () => {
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

  const verdicts = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "CASE-1",
        testId: "t-trunc",
        titlePath: ["spec.ts", "trunc"],
        title: "spec > trunc",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
        bundlePath: caseBundle,
      },
    ],
    bundles: new Map<string, CheckBundleInfo>([
      [
        "CASE-1",
        {
          status: finalized.status,
          bytes: finalized.documents.reduce((sum, d) => sum + d.bytes, 0),
          atMs: finalized.atMs,
          captureErrors: finalized.captureErrors ?? [],
        },
      ],
    ]),
    runDirDisplay: ".ui-verify/runs/run-trunc",
  });
  assert.equal(verdicts.exitCode, 2);
  assert.match(verdicts.text, /ERROR Capture bundle for spec > trunc was truncated at 3500 ms/);
});

test("bundle writer catches stream errors without uncaught exceptions and verdict rejects error bundles", async () => {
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

  const verdicts = renderCheckVerdicts({
    records: [
      {
        kind: "test",
        caseId: "CASE-ERR",
        testId: "t-err",
        titlePath: ["spec.ts", "err"],
        title: "spec > err",
        status: "passed",
        expectedStatus: "passed",
        durationMs: 100,
        bundlePath: errMetaDir,
      },
    ],
    bundles: new Map<string, CheckBundleInfo>([
      [
        "CASE-ERR",
        {
          status: errMeta.status,
          bytes: errMeta.documents.reduce((sum, d) => sum + d.bytes, 0),
          atMs: errMeta.atMs,
          captureErrors: errMeta.captureErrors ?? [],
        },
      ],
    ]),
    runDirDisplay: ".ui-verify/runs/run-err",
  });
  assert.equal(verdicts.exitCode, 2);
  assert.match(verdicts.text, /ERROR Capture error for spec > err: Simulated sink write failure/);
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

  // bundleDigest deterministically incorporates meta bytes and document digests.
  const reportDir = path.join(root, "report");
  await writeBundleFromRecording(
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
    { caseId: "CASE-DIG" },
  );
  const reportMetaBytes = await fs.readFile(path.join(reportDir, "meta.json"));
  const reportMeta = await readBundleMeta(reportDir);
  const digestOne = bundleDigest(reportMetaBytes, reportMeta);
  assert.match(digestOne, /^[a-f0-9]{64}$/);
  assert.equal(bundleDigest(reportMetaBytes, reportMeta), digestOne);
  const alteredDoc = reportMeta.documents[0];
  assert.ok(alteredDoc);
  const digestTwo = bundleDigest(reportMetaBytes, {
    ...reportMeta,
    documents: [{ ...alteredDoc, sha256: "f".repeat(64) }],
  });
  assert.notEqual(digestTwo, digestOne);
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
});

test("readBundleAsRecording restores legacy .json/.json.gz defaults while rejecting unknown keys", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-legacy-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const legacyPayload = {
    version: 1,
    provider: "rrweb",
    documents: [
      {
        documentId: "doc-legacy-1",
        events: [{ type: 2, timestamp: 100, data: {} }],
      },
    ],
  };
  const jsonPath = path.join(root, "legacy.json");
  const gzPath = path.join(root, "legacy.json.gz");
  await fs.writeFile(jsonPath, JSON.stringify(legacyPayload));
  await fs.writeFile(gzPath, gzipSync(JSON.stringify(legacyPayload)));

  for (const filePath of [jsonPath, gzPath]) {
    const rec = await readBundleAsRecording(filePath);
    assert.equal(rec.source, "manual");
    assert.equal(rec.documents[0]?.url, "");
  }

  const badTop = path.join(root, "bad-top.json");
  await fs.writeFile(badTop, JSON.stringify({ ...legacyPayload, extraField: 1 }));
  await assert.rejects(readBundleAsRecording(badTop), /extraField/);

  const badDoc = path.join(root, "bad-doc.json");
  await fs.writeFile(
    badDoc,
    JSON.stringify({
      ...legacyPayload,
      documents: [{ ...legacyPayload.documents[0], extraDocField: 1 }],
    }),
  );
  await assert.rejects(readBundleAsRecording(badDoc), /extraDocField/);
});

test("readBundleHar, readBundleAsRecording, and copyBundle verify network.har and sha1 body files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-har-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "case");
  const copyDir = path.join(root, "copied");

  await writeBundleFromRecording(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      source: "automated",
      caseId: "har-case",
      documents: [
        {
          documentId: "30000000-0000-4000-8000-000000000001",
          url: "http://127.0.0.1:4100/assets.html",
          events: [{ type: 2, timestamp: 1000, data: { node: { type: 0, id: 1, childNodes: [] } } }],
        },
      ],
    },
    bundleDir,
    { bypassCSP: true },
  );

  const meta = await readBundleMeta(bundleDir);
  assert.equal(meta.bypassCSP, true);
  assert.equal(await readBundleHar(bundleDir), null);

  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
  const svgSha1 = createHash("sha1").update(svgBytes).digest("hex");
  const bodyFile = `${svgSha1}.svg`;
  await fs.writeFile(path.join(bundleDir, bodyFile), svgBytes);

  await fs.writeFile(
    bundleHarPath(bundleDir),
    JSON.stringify({
      log: {
        version: "1.2",
        entries: [
          {
            request: { method: "GET", url: "http://127.0.0.1:4100/tile.svg" },
            response: {
              status: 200,
              statusText: "OK",
              headers: [{ name: "content-type", value: "image/svg+xml" }],
              content: { size: svgBytes.length, mimeType: "image/svg+xml", _file: bodyFile },
            },
          },
        ],
      },
    }),
  );

  const verified = await readBundleHar(bundleDir);
  assert.ok(verified);
  assert.deepEqual(verified.bodyFiles, [bodyFile]);
  const loadedBody = await readHarContentBuffer(
    bundleDir,
    verified.archive.log.entries[0]?.response.content,
  );
  assert.equal(loadedBody.equals(svgBytes), true);

  await copyBundle(bundleDir, copyDir);
  const copiedHar = await readBundleHar(copyDir);
  assert.ok(copiedHar);
  assert.deepEqual(copiedHar.bodyFiles, [bodyFile]);
  const rec = await readBundleAsRecording(copyDir);
  assert.equal(rec.documents.length, 1);

  // Tamper body file -> reject in readBundleHar, readBundleAsRecording, readHarContentBuffer, and copyBundle
  await fs.writeFile(path.join(bundleDir, bodyFile), Buffer.from("tampered"));
  await assert.rejects(readBundleHar(bundleDir), /digest mismatch/);
  await assert.rejects(readBundleAsRecording(bundleDir), /digest mismatch/);
  await assert.rejects(
    readHarContentBuffer(bundleDir, { _file: bodyFile }),
    /digest mismatch/,
  );
  await assert.rejects(copyBundle(bundleDir, path.join(root, "copied-bad")), /digest mismatch/);

  // Missing body file -> reject
  await fs.unlink(path.join(bundleDir, bodyFile));
  await assert.rejects(readBundleHar(bundleDir), /missing HAR body/);
  await assert.rejects(readHarContentBuffer(bundleDir, { _file: bodyFile }), /missing HAR body/);

  // Escaping symlink -> reject
  const outsideFile = path.join(root, "outside.svg");
  await fs.writeFile(outsideFile, svgBytes);
  await fs.symlink(outsideFile, path.join(bundleDir, bodyFile));
  await assert.rejects(readBundleHar(bundleDir), /leaves bundle/);

  // Invalid filename -> reject
  await fs.writeFile(
    bundleHarPath(bundleDir),
    JSON.stringify({
      log: {
        version: "1.2",
        entries: [
          {
            request: { method: "GET", url: "http://127.0.0.1:4100/tile.svg" },
            response: { status: 200, content: { _file: "../escape.svg" } },
          },
        ],
      },
    }),
  );
  await assert.rejects(readBundleHar(bundleDir), /Invalid HAR body filename/);
});

test("saveBlob deduplicates sha256 sidecars, enforces ceiling, and readBundleBlobs/copyBundle reject tampering", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-blobs-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "case");
  const copyDir = path.join(root, "copied");

  const writer = await openBundleWriter(bundleDir, {
    caseId: "BLOB-1",
    runId: "run-blob",
    source: "automated",
    testedCommit: "abc1234",
    recorderVersion: "2.2.0",
    maxBytes: 1024 * 1024,
  });

  const payload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="20"/></svg>');
  const firstSave = await writer.saveBlob(payload);
  assert.equal(firstSave.truncated, false);
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  assert.equal(firstSave.sha256, expectedSha);

  const dupSave = await writer.saveBlob(payload);
  assert.equal(dupSave.truncated, false);
  assert.equal(dupSave.sha256, expectedSha);

  await writer.appendBatch({
    documentId: "40000000-0000-4000-8000-000000000001",
    pageId: "context-1-page-1",
    url: "https://fixture.test/blobs",
    ndjson:
      [
        JSON.stringify({ type: 4, timestamp: 1000, data: { href: "https://fixture.test/blobs", width: 200, height: 200 } }),
        JSON.stringify({ type: 2, timestamp: 1001, data: { node: { type: 0, id: 1, childNodes: [] } } }),
        JSON.stringify({
          type: 5,
          timestamp: 1002,
          data: {
            tag: "ui-verify",
            payload: { kind: "blob", url: "blob:https://fixture.test/1", sha256: expectedSha, type: "image/svg+xml" },
          },
        }),
        JSON.stringify({ type: 5, timestamp: 1003, data: { tag: "ui-verify", payload: { kind: "end" } } }),
      ].join("\n") + "\n",
    final: true,
  });
  await writer.finalize();

  const blobs = await readBundleBlobs(bundleDir, [expectedSha]);
  assert.equal(blobs.get(expectedSha)?.equals(payload), true);

  await copyBundle(bundleDir, copyDir);
  const copiedBlobs = await readBundleBlobs(copyDir, [expectedSha]);
  assert.equal(copiedBlobs.get(expectedSha)?.equals(payload), true);
  const rec = await readBundleAsRecording(copyDir);
  assert.equal(rec.documents.length, 1);

  // Tamper blob bytes -> digest mismatch on readBundleBlobs, readBundleAsRecording, and copyBundle
  const blobPath = path.join(bundleBlobsDir(bundleDir), expectedSha);
  await fs.writeFile(blobPath, Buffer.from("corrupted"));
  await assert.rejects(readBundleBlobs(bundleDir), /digest mismatch/);
  await assert.rejects(readBundleAsRecording(bundleDir), /digest mismatch/);
  await assert.rejects(copyBundle(bundleDir, path.join(root, "copy-tampered")), /digest mismatch/);

  // Unexpected filename in blobs dir -> reject
  await fs.writeFile(blobPath, payload);
  await fs.writeFile(path.join(bundleBlobsDir(bundleDir), "not-a-sha256"), Buffer.from("x"));
  await assert.rejects(readBundleBlobs(bundleDir), /Invalid bundle blob filename/);
  await fs.unlink(path.join(bundleBlobsDir(bundleDir), "not-a-sha256"));

  // Missing referenced blob -> reject
  await fs.unlink(blobPath);
  await assert.rejects(readBundleAsRecording(bundleDir), /missing blob/);
  await assert.rejects(copyBundle(bundleDir, path.join(root, "copy-missing")), /missing blob/);

  // Escaping symlink -> reject
  const outsideBlob = path.join(root, "outside-blob");
  await fs.writeFile(outsideBlob, payload);
  await fs.symlink(outsideBlob, blobPath);
  await assert.rejects(readBundleBlobs(bundleDir), /leaves bundle/);

  // Truncation ceiling check on saveBlob
  const smallDir = path.join(root, "small-cap");
  const smallWriter = await openBundleWriter(smallDir, {
    caseId: "BLOB-CAP",
    maxBytes: 128,
  });
  const over = await smallWriter.saveBlob(Buffer.alloc(256, 7));
  assert.equal(over.truncated, true);
  const smallMeta = await smallWriter.finalize();
  assert.equal(smallMeta.status, "truncated");
});

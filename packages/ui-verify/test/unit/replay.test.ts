import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_BUNDLE_MAX_BYTES, openBundleWriter, readBundleMeta } from "../../src/bundle.ts";
import {
  replayConfig,
  readableTimeline,
  observeReplay,
  writeReplay,
  type ReplayBrowserContext,
  type ReplayPageLike,
} from "../../src/replay.ts";
import type { Recording, RrwebEvent } from "../../src/types.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const recording = (): Recording => ({
  version: 1,
  provider: "rrweb",
  runId: "run-one",
  caseId: "CASE-1",
  source: "automated",
  testedCommit: "abc123",
  documents: [
    {
      documentId: "document-one",
      url: "https://fixture.test/",
      events: [
        { type: 2, timestamp: 1000, data: {} },
        {
          type: 5,
          timestamp: 1200,
          data: { tag: "ui-verify", payload: { kind: "state", text: "Saved amount 40" } },
        },
        { type: 5, timestamp: 1300, data: { tag: "ui-verify", payload: { kind: "end" } } },
      ],
    },
  ],
});
test("capture stops cleanly at the compressed ceiling and rejects subsequent batches", async () => {
  let binding:
    | ((source: { page: ReplayPageLike; frame: unknown }, arg: unknown) => Promise<unknown>)
    | undefined;
  const frame = {};
  const page: ReplayPageLike = {
    mainFrame: () => frame,
    async evaluate<R>(): Promise<R> {
      throw new Error("stub page evaluate");
    },
  };
  const context: ReplayBrowserContext = {
    on() {},
    async exposeBinding(_name, fn) {
      binding = async (source, arg) => fn(source, arg);
    },
    async addInitScript() {},
    pages: () => [],
  };
  const stop = await observeReplay(context, { title: "[CASE-1] cap" }, {
    provider: "rrweb",
    maxBytes: 100_000,
  });
  assert.ok(binding);
  const emit = binding;
  const send = async (events: RrwebEvent[]) =>
    emit(
      { page, frame },
      {
        documentId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        url: "https://fixture.test/",
        ndjson: events.map((e) => JSON.stringify(e)).join("\n"),
        count: events.length,
        firstTs: events[0]?.timestamp,
        lastTs: events.at(-1)?.timestamp,
        hasSnapshot: events.some((e) => e.type === 2),
      },
    );
  await send([{ type: 2, timestamp: 1000, data: {} }]);
  // High-entropy incompressible payload crosses the 100 KB gzip ceiling; later batches must be rejected.
  const noise = randomBytes(150_000).toString("base64");
  const over = await send([{ type: 3, timestamp: 1100, data: { text: noise } }]);
  const after = await send([
    {
      type: 5,
      timestamp: 1200,
      data: { tag: "ui-verify", payload: { kind: "state", text: "must not retain" } },
    },
  ]);
  assert.deepEqual(over, { truncated: true, atMs: 1100 });
  assert.deepEqual(after, { truncated: true, atMs: 1100 });
  const result = await stop();
  assert.equal(result.truncated, true);
  const firstDoc = result.documents[0];
  assert.ok(firstDoc);
  assert.equal(firstDoc.truncated, true);
  assert.ok(!firstDoc.events.some((e) => e.timestamp === 1200));
  assert.deepEqual(
    firstDoc.events.map((e) => e.timestamp),
    [1000, 1100],
  );
});
test("local recorder config defaults to 1 GiB compressed and rejects removed/dashboard options", () => {
  assert.equal(replayConfig(undefined), null);
  assert.deepEqual(replayConfig({ provider: "rrweb" }), {
    provider: "rrweb",
    maxBytes: DEFAULT_BUNDLE_MAX_BYTES,
  });
  for (const config of [
    null,
    { provider: "posthog" },
    { provider: "rrweb", projectUrl: "https://us.posthog.com/project/1" },
    { provider: "rrweb", maxBytes: 10 },
    { provider: "rrweb", maxBytes: Infinity },
    { provider: "rrweb", maxBytes: DEFAULT_BUNDLE_MAX_BYTES + 1 },
    { provider: "rrweb", showInputValues: true },
    { provider: "rrweb", showInputValues: false },
  ])
    assert.throws(() => replayConfig(config));
});
test("writeReplay writes durable local files and unsafe text stays escaped data", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-replay-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const outDir = path.join(root, "out");
  const result = await writeReplay(recording(), outDir, "case-1", {
    outcome: "failed",
    requirement: "</script><script>alert(1)</script>",
    expected: "Saved amount 42",
  });
  assert.equal(result.status, "recorded");
  assert.match(
    await fs.readFile(path.join(outDir, result.files.timeline), "utf8"),
    /Saved amount 40/,
  );
  assert.ok(result.files.bundle);
  assert.ok(result.files.player);
  assert.ok(
    !(await fs.readFile(path.join(outDir, result.files.player), "utf8")).includes(
      "</script><script>alert(1)",
    ),
  );
});
test("timeline bounds model input and makes partial/missing snapshots explicit", () => {
  const replay = recording();
  const doc = replay.documents[0];
  assert.ok(doc);
  doc.events.splice(0, 1);
  replay.truncated = true;
  const text = readableTimeline(replay);
  assert.match(text, /missing full DOM snapshot/);
  assert.match(text, /Partial recording/);
  doc.events = Array.from({ length: 100 }, (_, n) => ({
    type: 5,
    timestamp: 1200 + n,
    data: { tag: "ui-verify", payload: { kind: "state", text: "x".repeat(2000) } },
  }));
  assert.ok(readableTimeline(replay).length < 33_000);
  assert.match(readableTimeline(replay), /Timeline limited/);
});
test("observeReplay records binding errors, invalid batches, and page deliveryError as capture errors", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-replay-err-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const setup = async (
    bundleDir: string,
    pageStopResult?: {
      documentId: string;
      eventCount: number;
      truncated: boolean;
      deliveryError: string | null;
    },
  ) => {
    let binding:
      | ((source: { page: ReplayPageLike; frame: unknown }, arg: unknown) => Promise<unknown>)
      | undefined;
    const frame = {};
    const page: ReplayPageLike = {
      mainFrame: () => frame,
      evaluate<R>(fn: () => R): Promise<R> {
        if (pageStopResult === undefined) {
          return Promise.reject(new Error("stub page evaluate"));
        }
        const hadWindow = Object.hasOwn(globalThis, "window");
        const prevWindow: unknown = Reflect.get(globalThis, "window");
        Reflect.set(globalThis, "window", {
          uiVerifyReplay: { stop: async () => pageStopResult },
        });
        return new Promise<R>((resolve, reject) => {
          try {
            resolve(fn());
          } catch (err) {
            reject(err);
          } finally {
            if (hadWindow) Reflect.set(globalThis, "window", prevWindow);
            else Reflect.deleteProperty(globalThis, "window");
          }
        });
      },
    };
    const writer = await openBundleWriter(bundleDir, {
      caseId: "CASE-ERR",
      runId: "run-err",
      source: "automated",
      recorderVersion: "2.2.0",
    });
    const context: ReplayBrowserContext = {
      on() {},
      async exposeBinding(_name, fn) {
        binding = async (source, arg) => fn(source, arg);
      },
      async addInitScript() {},
      pages: () => (pageStopResult !== undefined ? [page] : []),
    };
    const stop = await observeReplay(
      context,
      { title: "[CASE-ERR] err" },
      { provider: "rrweb" },
      { bundle: writer, runId: "run-err" },
    );
    assert.ok(binding);
    return { binding, frame, page, writer, stop };
  };

  // 1. appendBatch SchemaError is caught in the binding handler and marks the writer failed.
  const schemaCase = await setup(path.join(root, "schema-err"));
  const schemaRes = await schemaCase.binding(
    { page: schemaCase.page, frame: schemaCase.frame },
    {
      documentId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      url: "https://fixture.test/",
      ndjson: JSON.stringify({ notAnEvent: true }),
      count: 1,
      firstTs: 1000,
      lastTs: 1000,
    },
  );
  assert.deepEqual(schemaRes, { truncated: true, atMs: 1000 });
  await schemaCase.stop();
  await schemaCase.writer.finalize();
  const schemaMeta = await readBundleMeta(schemaCase.writer.dir);
  assert.equal(schemaMeta.status, "error");
  assert.ok(schemaMeta.captureErrors?.some((e) => e.includes("Replay batch failed")));

  // 2. Invalid batch schema and bad documentId are recorded as capture errors.
  const invalidBatchCase = await setup(path.join(root, "invalid-schema"));
  const badSchemaRes = await invalidBatchCase.binding(
    { page: invalidBatchCase.page, frame: invalidBatchCase.frame },
    { bogus: true },
  );
  assert.deepEqual(badSchemaRes, { truncated: true });
  await invalidBatchCase.stop();
  await invalidBatchCase.writer.finalize();
  const badSchemaMeta = await readBundleMeta(invalidBatchCase.writer.dir);
  assert.equal(badSchemaMeta.status, "error");
  assert.ok(badSchemaMeta.captureErrors?.some((e) => e.includes("Invalid replay batch")));

  const badDocIdCase = await setup(path.join(root, "bad-doc-id"));
  const badDocRes = await badDocIdCase.binding(
    { page: badDocIdCase.page, frame: badDocIdCase.frame },
    {
      documentId: "not-a-uuid",
      url: "https://fixture.test/",
      ndjson: "",
      count: 0,
    },
  );
  assert.deepEqual(badDocRes, { truncated: true });
  await badDocIdCase.stop();
  await badDocIdCase.writer.finalize();
  const badDocMeta = await readBundleMeta(badDocIdCase.writer.dir);
  assert.equal(badDocMeta.status, "error");
  assert.ok(badDocMeta.captureErrors?.some((e) => e.includes("Invalid replay documentId")));

  // 3. Page deliveryError returned by stop() is propagated to writer.fail().
  const pageErrCase = await setup(path.join(root, "page-delivery-err"), {
    documentId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    eventCount: 1,
    truncated: true,
    deliveryError: "Error: sink rejected",
  });
  const stopped = await pageErrCase.stop();
  await pageErrCase.writer.finalize();
  assert.equal(stopped.truncated, true);
  assert.ok(stopped.captureErrors?.some((e) => e.includes("sink rejected")));
  const pageErrMeta = await readBundleMeta(pageErrCase.writer.dir);
  assert.equal(pageErrMeta.status, "error");

  // 4. page.evaluate(stop) throwing (e.g. crashed page) records failure instead of leaving status partial.
  const crashCase = await setup(path.join(root, "page-crash"));
  let crashStop: (() => Promise<Recording>) | undefined;
  const crashContext: ReplayBrowserContext = {
    on() {},
    async exposeBinding() {},
    async addInitScript() {},
    pages: () => [crashCase.page],
  };
  crashStop = await observeReplay(
    crashContext,
    { title: "[CASE-CRASH] crash" },
    { provider: "rrweb" },
    { bundle: crashCase.writer, runId: "run-err" },
  );
  const crashStopped = await crashStop();
  const crashMeta = await crashCase.writer.finalize();
  assert.ok(crashStopped.captureErrors?.some((e) => e.includes("Browser stop failed: stub page evaluate")));
  assert.equal(crashMeta.status, "error");
  assert.equal(typeof crashMeta.atMs, "number");
  assert.ok(crashMeta.captureErrors?.some((e) => e.includes("Browser stop failed: stub page evaluate")));
});

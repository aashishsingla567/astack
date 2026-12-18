import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  SchemaError,
  blobPayloadSchema,
  bundleMetaSchema,
  harArchiveSchema,
  identitySchema,
  jsonSchemaFor,
  packagedReviewMetadataSchema,
  parse,
  projectConfigSchema,
  recordingSchema,
  renderReportSchema,
  replayBatchPayloadSchema,
  replayBlobPayloadSchema,
  resolveSchemaName,
  resultCaseSchema,
  resultSchema,
  rrwebEventSchema,
  schemaNames,
  uiVerifyEventPayloadSchema,
  verdictRecordSchema,
} from "../../src/schemas.ts";

test("strict boundary schemas reject unknown keys and name file and field in SchemaError", () => {
  const validIdentity = { head: "abc123", dirty: false, diffHash: null };
  const validDoc = {
    n: 1,
    documentId: "11111111-1111-4111-8111-111111111111",
    url: "http://127.0.0.1:3000/",
    startedAt: 1000,
    events: 2,
    bytes: 120,
  };
  const validMeta = {
    version: 1,
    case: "case-1",
    source: "automated",
    status: "recorded",
    documents: [validDoc],
  };
  const validResult = {
    version: 1,
    id: "20261217-1200-abcd",
    runDir: "/tmp/run",
    root: "/tmp/project",
    startedAt: "2026-12-17T12:00:00.000Z",
    finishedAt: "2026-12-17T12:00:02.000Z",
    identity: validIdentity,
    testFiles: { "tests/a.spec.ts": "deadbeef" },
    runtime: {
      toolkit: "0.1.0",
      node: "v24.0.0",
      playwright: "1.60.0",
      rrweb: "2.2.0",
      browser: "chromium",
    },
    executionStatus: "passed",
    evidenceStatus: "complete-per-page",
    planned: 1,
    counts: { passed: 1, failed: 0, skipped: 0 },
    cases: [{ id: "case-1", title: "a > b", outcome: "passed", evidenceStatus: "complete-per-page" }],
    publicationStatus: "not-published",
  };
  const validReview = {
    path: "review.mp4",
    bytes: 1000,
    duration: 2.5,
    sha256: "abc",
    source: "rrweb-replay",
    encoding: "H.264",
    processing: "10 fps",
    editing: "skip-idle",
    retention: "compact",
    mapping: [{ kind: "case-card", caseId: "case-1", reviewStart: 0, reviewEnd: 0.6 }],
  };
  const validRender = {
    version: 1,
    fps: 30,
    frames: 60,
    assetMisses: [],
    unsettled: [],
  };
  const validVerdict = {
    kind: "test",
    caseId: "case-1",
    testId: "t1",
    titlePath: ["form.spec.ts", "saves"],
    title: "form > saves",
    status: "passed",
    expectedStatus: "passed",
    durationMs: 100,
  };
  const validRecording = {
    version: 1,
    provider: "rrweb",
    documents: [{ documentId: "doc-1", events: [{ type: 2, timestamp: 1000, data: {} }] }],
  };
  const validBatch = {
    documentId: "11111111-1111-4111-8111-111111111111",
    url: "http://127.0.0.1/",
    ndjson: "",
    count: 0,
  };

  const cases = [
    ["identity.json", identitySchema, validIdentity],
    ["meta.json", bundleMetaSchema, validMeta],
    ["result.json", resultSchema, validResult],
    ["review.json", packagedReviewMetadataSchema, validReview],
    ["render.json", renderReportSchema, validRender],
    ["verdicts.jsonl", verdictRecordSchema, validVerdict],
    ["ui-verify.json", projectConfigSchema, { readyUrl: "/" }],
    ["recording.json", recordingSchema, validRecording],
    ["batch", replayBatchPayloadSchema, validBatch],
  ] as const;

  for (const [label, schema, valid] of cases) {
    assert.doesNotThrow(() => parse(schema, valid, label));
    assert.throws(
      () => parse(schema, { ...valid, unexpectedField: true }, label),
      (error: unknown) =>
        error instanceof SchemaError &&
        error.message.includes(label) &&
        !error.message.includes(`${label}: ${label}`) &&
        error.message.includes("unexpectedField"),
    );
  }

  assert.throws(
    () => parse(bundleMetaSchema, { ...validMeta, documents: [{ ...validDoc, n: 0 }] }, "meta.json"),
    (error: unknown) =>
      error instanceof SchemaError &&
      error.message.includes("meta.json") &&
      !error.message.includes("meta.json: meta.json") &&
      error.message.includes("documents[0].n"),
  );
});

test("resultCaseSchema requires title, evidenceStatus, and literal replay.provider 'rrweb'", () => {
  const baseCase = {
    id: "case-1",
    title: "form > saves",
    outcome: "passed",
    evidenceStatus: "complete-per-page",
  };
  assert.doesNotThrow(() =>
    parse(
      resultCaseSchema,
      { ...baseCase, replay: { provider: "rrweb", status: "recorded", documents: 1, bytes: 100 } },
      "result case",
    ),
  );
  assert.throws(
    () => parse(resultCaseSchema, { id: "case-1", outcome: "passed", evidenceStatus: "complete-per-page" }, "result case"),
    (error: unknown) => error instanceof SchemaError && error.message.includes("title"),
  );
  assert.throws(
    () => parse(resultCaseSchema, { id: "case-1", title: "form > saves", outcome: "passed" }, "result case"),
    (error: unknown) => error instanceof SchemaError && error.message.includes("evidenceStatus"),
  );
  for (const badReplay of [{ status: "recorded" }, { provider: "other", status: "recorded" }]) {
    assert.throws(
      () => parse(resultCaseSchema, { ...baseCase, replay: badReplay }, "result case"),
      (error: unknown) => error instanceof SchemaError && error.message.includes("replay.provider"),
    );
  }
});

test("rrwebEventSchema keeps extra rrweb envelope keys and rejects malformed envelopes", () => {
  const parsed = parse(
    rrwebEventSchema,
    { type: 3, timestamp: 1234, data: { source: 1 }, delay: 50 },
    "rrweb event",
  );
  assert.equal(parsed.delay, 50);

  // Updated for Nit 8: parse prints the label once while retaining the field path.
  assert.throws(
    () => parse(rrwebEventSchema, { type: 2.5, timestamp: 1000 }, "rrweb event"),
    (error: unknown) =>
      error instanceof SchemaError &&
      error.message.includes("rrweb event") &&
      !error.message.includes("rrweb event: rrweb event") &&
      error.message.includes("type"),
  );
});

test("named schema registry resolves aliases and produces valid JSON Schema objects", () => {
  assert.equal(resolveSchemaName("result.json"), "result");
  assert.equal(resolveSchemaName("ui-verify.json"), "config");
  assert.equal(resolveSchemaName("nonexistent"), null);
  assert.equal(resolveSchemaName("toString"), null);
  assert.equal(resolveSchemaName("constructor"), null);

  for (const name of schemaNames()) {
    assert.equal(resolveSchemaName(name), name);
    const jsonSchema = jsonSchemaFor(name);
    assert.equal(typeof jsonSchema.$schema, "string");
  }
});

test("harArchiveSchema validates HAR 1.2 archives with attached sha1 content and rejects malformed entries", () => {
  const parsed = parse(
    harArchiveSchema,
    {
      log: {
        version: "1.2",
        entries: [
          {
            request: {
              method: "GET",
              url: "http://127.0.0.1:4100/assets/tile.svg",
              headers: [{ name: "accept", value: "image/*" }],
            },
            response: {
              status: 200,
              statusText: "OK",
              headers: [{ name: "content-type", value: "image/svg+xml" }],
              content: {
                size: 42,
                mimeType: "image/svg+xml",
                _file: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg",
                _sha1: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              },
            },
          },
        ],
      },
    },
    "network.har",
  );
  assert.equal(parsed.log.entries.length, 1);

  assert.throws(
    () => parse(harArchiveSchema, { log: { version: "1.2" } }, "network.har"),
    /entries/,
  );
  assert.throws(
    () =>
      parse(
        harArchiveSchema,
        {
          log: {
            version: "1.2",
            entries: [
              {
                request: { method: "GET", url: "http://127.0.0.1:4100/x" },
                response: { status: "200" },
              },
            ],
          },
        },
        "network.har",
      ),
    /status/,
  );
});

test("blobPayloadSchema, uiVerifyEventPayloadSchema, and replayBlobPayloadSchema enforce strict shapes", () => {
  const validSha = "b".repeat(64);
  const blobEvent = parse(
    uiVerifyEventPayloadSchema,
    { kind: "blob", url: "blob:http://127.0.0.1/1", sha256: validSha, type: "image/png" },
    "blob marker",
  );
  assert.equal(blobEvent.kind, "blob");

  assert.throws(
    () =>
      parse(
        blobPayloadSchema,
        { kind: "blob", url: "blob:http://127.0.0.1/1", sha256: "short", type: "image/png" },
        "blob marker",
      ),
    /sha256/,
  );

  const wire = parse(
    replayBlobPayloadSchema,
    { dataBase64: "AAAA", type: "image/svg+xml" },
    "blob wire payload",
  );
  assert.equal(wire.type, "image/svg+xml");
  assert.throws(
    () =>
      parse(
        replayBlobPayloadSchema,
        { dataBase64: "AAAA", type: "image/svg+xml", extra: 1 },
        "blob wire payload",
      ),
    /extra/,
  );
});

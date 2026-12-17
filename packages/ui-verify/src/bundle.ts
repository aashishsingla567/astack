import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  array,
  boolean,
  errorMessage,
  integer,
  isRecord,
  literal,
  nullable,
  number,
  object,
  optional,
  parse,
  string,
  type Infer,
} from "./schema.ts";
import {
  identitySchema,
  rrwebEventSchema,
  type Identity,
  type Recording,
  type ReplayDocument,
  type RrwebEvent,
} from "./types.ts";

export const DEFAULT_BUNDLE_MAX_BYTES = 1024 * 1024 * 1024;
export const BATCH_FLUSH_MS = 100;
export const BATCH_FLUSH_BYTES = 256 * 1024;

export const bundleStatusSchema = literal(
  "recording",
  "recorded",
  "partial",
  "unavailable",
  "truncated",
  "error",
);
export type BundleStatus = Infer<typeof bundleStatusSchema>;

export const bundleDocumentMetaSchema = object({
  n: integer,
  documentId: string,
  pageId: optional(string),
  url: string,
  startedAt: number,
  events: integer,
  bytes: integer,
  sha256: optional(string),
  hasSnapshot: optional(boolean),
  hasEnd: optional(boolean),
  truncated: optional(boolean),
  storageError: optional(nullable(string)),
});
export type BundleDocumentMeta = Infer<typeof bundleDocumentMetaSchema>;

export const bundleMetaSchema = object({
  version: literal(1),
  case: string,
  testId: optional(string),
  runId: optional(string),
  source: literal("automated", "manual"),
  testedCommit: optional(string),
  testedIdentity: optional(identitySchema),
  recorderVersion: optional(string),
  status: bundleStatusSchema,
  atMs: optional(number),
  bypassCSP: optional(boolean),
  documents: array(bundleDocumentMetaSchema),
  missingPages: optional(array(string)),
  captureErrors: optional(array(string)),
  requirement: optional(string),
  expected: optional(string),
  outcome: optional(string),
});
export type BundleMeta = Infer<typeof bundleMetaSchema>;

export interface BundleBatch {
  documentId: string;
  pageId?: string;
  url: string;
  ndjson: string;
  count?: number;
  firstTs?: number;
  lastTs?: number;
  hasSnapshot?: boolean;
  hasEnd?: boolean;
  final?: boolean;
}

export interface BundleWriterOptions {
  caseId: string;
  testId?: string;
  runId?: string;
  source?: "automated" | "manual";
  testedCommit?: string;
  testedIdentity?: Identity;
  recorderVersion?: string;
  bypassCSP?: boolean;
  maxBytes?: number;
}

export interface BundleFinalizeOptions {
  missingPages?: string[];
  storageErrors?: Record<string, string>;
  truncated?: boolean;
  requirement?: string;
  expected?: string;
  outcome?: string;
}

export interface BundleWriter {
  readonly dir: string;
  readonly metaPath: string;
  appendBatch(batch: BundleBatch): Promise<{ truncated: boolean; atMs?: number }>;
  fail(message: string, atMs?: number): Promise<void>;
  finalize(options?: BundleFinalizeOptions): Promise<BundleMeta>;
  meta(): BundleMeta;
}

interface OpenDocState {
  meta: BundleDocumentMeta;
  filePath: string;
  gz: zlib.Gzip | null;
  out: fs.WriteStream | null;
  streamError?: Error;
  openReady?: Promise<void>;
}

const digest = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

async function writeJSON(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(temp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      await fsp.rm(temp, { force: true });
    }
  }
}

async function digestFile(filePath: string): Promise<string> {
  const hasher = createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hasher.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return hasher.digest("hex");
}

/** Computes a digest binding `meta.json` and every document's compressed `sha256`. */
export function bundleDigest(metaBytes: Uint8Array, meta: BundleMeta): string {
  return digest(
    JSON.stringify({
      metaSha256: digest(metaBytes),
      documents: meta.documents.map((doc) => ({ n: doc.n, sha256: doc.sha256 ?? null })),
    }),
  );
}

function docFileName(n: number): string {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid bundle document number: ${n}`);
  }
  return `doc-${n}.jsonl.gz`;
}

/** Returns the verified `doc-<n>.jsonl.gz` path inside `bundleDir`. */
export function bundleDocumentPath(bundleDir: string, n: number): string {
  return path.join(bundleDir, docFileName(n));
}

function summarizeBatchLines(ndjson: string): {
  count: number;
  firstTs: number | undefined;
  lastTs: number | undefined;
  hasSnapshot: boolean;
  hasEnd: boolean;
} {
  let count = 0;
  let firstTs: number | undefined;
  let lastTs: number | undefined;
  let hasSnapshot = false;
  let hasEnd = false;
  for (const rawLine of ndjson.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    count++;
    const parsed: unknown = JSON.parse(line);
    const event = parse(rrwebEventSchema, parsed, "rrweb event");
    if (firstTs === undefined) firstTs = event.timestamp;
    lastTs = event.timestamp;
    if (event.type === 2) hasSnapshot = true;
    if (markerKind(event) === "end") hasEnd = true;
  }
  return { count, firstTs, lastTs, hasSnapshot, hasEnd };
}

function flushGzip(gz: zlib.Gzip): Promise<void> {
  if (gz.destroyed) {
    return Promise.reject(new Error("Gzip stream destroyed"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      gz.off("error", onError);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => done(err);
    gz.once("error", onError);
    gz.flush(zlib.constants.Z_SYNC_FLUSH, () => done());
  });
}

function writeGzipChunk(gz: zlib.Gzip, chunk: string): Promise<void> {
  if (gz.destroyed) {
    return Promise.reject(new Error("Gzip stream destroyed"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      gz.off("error", onError);
      gz.off("drain", onDrain);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => done(err);
    const onDrain = () => done();
    gz.once("error", onError);
    const ok = gz.write(chunk, "utf8");
    if (ok) {
      done();
      return;
    }
    gz.once("drain", onDrain);
  });
}

function closeGzipStream(gz: zlib.Gzip, out: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      gz.off("error", onError);
      out.off("error", onError);
      out.off("finish", onFinish);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => done(err);
    const onFinish = () => done();
    gz.once("error", onError);
    out.once("error", onError);
    out.once("finish", onFinish);
    gz.end();
  });
}

/** Creates a streaming gzip JSONL bundle writer at `dir`. */
export async function openBundleWriter(
  dir: string,
  options: BundleWriterOptions,
): Promise<BundleWriter> {
  const maxBytes = options.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Bundle maxBytes must be a positive integer");
  }
  const resolvedDir = path.resolve(dir);
  await fsp.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  const metaPath = path.join(resolvedDir, "meta.json");

  const docsById = new Map<string, OpenDocState>();
  const docsOrdered: OpenDocState[] = [];
  const captureErrors: string[] = [];
  let compressedBytes = 0;
  let status: BundleStatus = "recording";
  let atMs: number | undefined;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const currentMeta = (extra: Partial<BundleMeta> = {}): BundleMeta => ({
    version: 1,
    case: options.caseId,
    ...(options.testId !== undefined ? { testId: options.testId } : {}),
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    source: options.source ?? "automated",
    ...(options.testedCommit !== undefined ? { testedCommit: options.testedCommit } : {}),
    ...(options.testedIdentity !== undefined ? { testedIdentity: options.testedIdentity } : {}),
    ...(options.recorderVersion !== undefined ? { recorderVersion: options.recorderVersion } : {}),
    status,
    ...(atMs !== undefined ? { atMs } : {}),
    ...(options.bypassCSP !== undefined ? { bypassCSP: options.bypassCSP } : {}),
    documents: docsOrdered.map((d) => ({ ...d.meta })),
    ...(captureErrors.length > 0 ? { captureErrors: [...captureErrors] } : {}),
    ...extra,
  });

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const isErrored = (): boolean => status === "error";

  const recordFailure = (message: string, errorAtMs?: number) => {
    status = "error";
    if (atMs === undefined) {
      atMs = errorAtMs ?? Date.now();
    }
    if (!captureErrors.includes(message)) {
      captureErrors.push(message);
    }
  };

  const persistFailureMeta = async () => {
    if (closed) return;
    await closeAllStreams();
    try {
      await writeJSON(metaPath, currentMeta());
    } catch (writeError) {
      recordFailure(`Failed to write bundle meta.json: ${errorMessage(writeError)}`);
    }
  };

  const closeDocStream = async (doc: OpenDocState): Promise<void> => {
    delete doc.openReady;
    if (!doc.gz || !doc.out) return;
    const gz = doc.gz;
    const out = doc.out;
    doc.gz = null;
    doc.out = null;
    if (doc.streamError || gz.destroyed || out.destroyed) {
      if (!gz.destroyed) gz.destroy();
      if (!out.destroyed) out.destroy();
      return;
    }
    try {
      await closeGzipStream(gz, out);
      const st = await fsp.stat(doc.filePath);
      doc.meta.bytes = st.size;
      doc.meta.sha256 = await digestFile(doc.filePath);
    } catch (error) {
      recordFailure(`Bundle stream close failed (${docFileName(doc.meta.n)}): ${errorMessage(error)}`);
    }
  };

  const closeAllStreams = async (): Promise<void> => {
    for (const doc of docsOrdered) {
      await closeDocStream(doc);
    }
    compressedBytes = docsOrdered.reduce((sum, doc) => sum + doc.meta.bytes, 0);
  };

  const openDocStream = (doc: OpenDocState, append: boolean) => {
    delete doc.streamError;
    if (append) {
      delete doc.meta.sha256;
    }
    const out = fs.createWriteStream(doc.filePath, {
      flags: append ? "a" : "w",
      mode: 0o600,
    });
    const gz = zlib.createGzip();
    let streamErrored = false;
    const onStreamError = (err: Error) => {
      if (doc.streamError === undefined) {
        doc.streamError = err;
      }
      if (!streamErrored) {
        streamErrored = true;
        recordFailure(`Bundle stream error (${docFileName(doc.meta.n)}): ${errorMessage(err)}`);
        if (!closed) {
          void enqueue(persistFailureMeta);
        }
      }
      if (!gz.destroyed) gz.destroy(err);
      if (!out.destroyed) out.destroy(err);
    };
    out.on("error", onStreamError);
    gz.on("error", onStreamError);
    gz.on("data", (chunk: Buffer) => {
      doc.meta.bytes += chunk.length;
      compressedBytes += chunk.length;
    });
    gz.pipe(out);
    doc.openReady = new Promise<void>((resolve) => {
      const done = () => {
        out.off("open", done);
        out.off("error", done);
        out.off("close", done);
        resolve();
      };
      out.once("open", done);
      out.once("error", done);
      out.once("close", done);
    });
    doc.gz = gz;
    doc.out = out;
  };

  await writeJSON(metaPath, currentMeta());

  return {
    dir: resolvedDir,
    metaPath,
    appendBatch(batch) {
      return enqueue(async () => {
        if (closed || status === "truncated" || status === "error") {
          return {
            truncated: status === "truncated" || status === "error",
            ...(atMs !== undefined ? { atMs } : {}),
          };
        }
        const normalized =
          batch.ndjson.length > 0 && !batch.ndjson.endsWith("\n")
            ? `${batch.ndjson}\n`
            : batch.ndjson;
        let doc = docsById.get(batch.documentId);
        if (!doc && normalized.length === 0) {
          return { truncated: false };
        }
        const info =
          normalized.length === 0
            ? {
                count: 0,
                firstTs: batch.firstTs,
                lastTs: batch.lastTs,
                hasSnapshot: Boolean(batch.hasSnapshot),
                hasEnd: Boolean(batch.hasEnd),
              }
            : batch.count !== undefined &&
                batch.hasSnapshot !== undefined &&
                batch.hasEnd !== undefined &&
                batch.firstTs !== undefined &&
                batch.lastTs !== undefined
              ? {
                  count: batch.count,
                  firstTs: batch.firstTs,
                  lastTs: batch.lastTs,
                  hasSnapshot: batch.hasSnapshot,
                  hasEnd: batch.hasEnd,
                }
              : summarizeBatchLines(normalized);

        if (!doc) {
          const n = docsOrdered.length + 1;
          const filePath = path.join(resolvedDir, docFileName(n));
          doc = {
            meta: {
              n,
              documentId: batch.documentId,
              ...(batch.pageId !== undefined ? { pageId: batch.pageId } : {}),
              url: batch.url,
              startedAt: info.firstTs ?? Date.now(),
              events: 0,
              bytes: 0,
              hasSnapshot: false,
              hasEnd: false,
            },
            filePath,
            gz: null,
            out: null,
          };
          docsById.set(batch.documentId, doc);
          docsOrdered.push(doc);
          openDocStream(doc, false);
        } else {
          if (batch.url) doc.meta.url = batch.url;
          if (batch.pageId && !doc.meta.pageId) doc.meta.pageId = batch.pageId;
          if (normalized.length > 0 && (!doc.gz || !doc.out)) {
            openDocStream(doc, true);
          }
        }

        if (compressedBytes >= maxBytes) {
          status = "truncated";
          atMs = info.firstTs ?? Date.now();
          doc.meta.truncated = true;
          await closeAllStreams();
          await writeJSON(metaPath, currentMeta());
          return { truncated: true, atMs };
        }

        if (normalized.length > 0 && doc.gz) {
          if (doc.openReady) {
            await doc.openReady;
            delete doc.openReady;
          }
          if (doc.streamError) {
            throw doc.streamError;
          }
          await writeGzipChunk(doc.gz, normalized);
          await flushGzip(doc.gz);
          doc.meta.events += info.count;
          if (info.hasSnapshot) doc.meta.hasSnapshot = true;
          if (info.hasEnd) doc.meta.hasEnd = true;
        }

        if (compressedBytes > maxBytes) {
          status = "truncated";
          atMs = info.lastTs ?? info.firstTs ?? Date.now();
          doc.meta.truncated = true;
          await closeAllStreams();
          await writeJSON(metaPath, currentMeta());
          return { truncated: true, atMs };
        }

        if (batch.final) {
          await closeDocStream(doc);
        }

        if (isErrored()) {
          return { truncated: true, ...(atMs !== undefined ? { atMs } : {}) };
        }
        return { truncated: false };
      });
    },
    fail(message, errorAtMs) {
      recordFailure(message, errorAtMs);
      return enqueue(persistFailureMeta);
    },
    finalize(finalizeOptions = {}) {
      return enqueue(async () => {
        await closeAllStreams();
        for (const doc of docsOrdered) {
          const storageError = finalizeOptions.storageErrors?.[doc.meta.documentId];
          if (storageError !== undefined) {
            doc.meta.storageError = storageError;
          }
        }
        const missingPages = finalizeOptions.missingPages?.length
          ? finalizeOptions.missingPages
          : undefined;
        if (finalizeOptions.truncated && status !== "error") {
          status = "truncated";
        }
        if (status !== "truncated" && status !== "error") {
          const hasSnapshots =
            docsOrdered.length > 0 && docsOrdered.every((d) => Boolean(d.meta.hasSnapshot));
          const partial =
            Boolean(missingPages?.length) ||
            docsOrdered.some(
              (d) =>
                Boolean(d.meta.truncated) ||
                Boolean(d.meta.storageError) ||
                !d.meta.hasEnd,
            );
          status = !hasSnapshots ? "unavailable" : partial ? "partial" : "recorded";
        }
        closed = true;
        const meta = currentMeta({
          ...(missingPages ? { missingPages } : {}),
          ...(finalizeOptions.requirement !== undefined
            ? { requirement: finalizeOptions.requirement }
            : {}),
          ...(finalizeOptions.expected !== undefined
            ? { expected: finalizeOptions.expected }
            : {}),
          ...(finalizeOptions.outcome !== undefined ? { outcome: finalizeOptions.outcome } : {}),
        });
        await writeJSON(metaPath, meta);
        return meta;
      });
    },
    meta() {
      return currentMeta();
    },
  };
}

export type ResolvedBundleSource =
  | { kind: "bundle"; dir: string; metaPath: string }
  | { kind: "file"; filePath: string };

/** Resolves a bundle directory, `meta.json`, or legacy `.json`/`.json.gz` file path. */
export async function resolveBundleSource(targetPath: string): Promise<ResolvedBundleSource> {
  const resolved = path.resolve(targetPath);
  const stat = await fsp.stat(resolved);
  if (stat.isDirectory()) {
    return { kind: "bundle", dir: resolved, metaPath: path.join(resolved, "meta.json") };
  }
  if (path.basename(resolved) === "meta.json") {
    return { kind: "bundle", dir: path.dirname(resolved), metaPath: resolved };
  }
  return { kind: "file", filePath: resolved };
}

/** Reads and schema-validates `meta.json` from a bundle directory or `meta.json` path. */
export async function readBundleMeta(bundleDirOrMetaPath: string): Promise<BundleMeta> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const raw: unknown = JSON.parse(await fsp.readFile(source.metaPath, "utf8"));
  return parse(bundleMetaSchema, raw, "bundle meta.json");
}

function expectedDocSha256(
  meta: BundleMeta,
  doc: BundleDocumentMeta | undefined,
  docNumber: number,
): string | undefined {
  if (!doc) {
    throw new Error(`Replay changed after recording: missing metadata for ${docFileName(docNumber)}`);
  }
  if (doc.sha256 !== undefined) return doc.sha256;
  if (meta.status !== "recording" && meta.status !== "error") {
    throw new Error(`Replay changed after recording: missing sha256 for ${docFileName(docNumber)}`);
  }
  return undefined;
}

async function* streamVerifiedDoc(
  bundleDir: string,
  docNumber: number,
  expectedSha256: string | undefined,
): AsyncGenerator<RrwebEvent> {
  const docPath = path.join(bundleDir, docFileName(docNumber));
  const realDir = await fsp.realpath(bundleDir);
  const realDoc = await fsp.realpath(docPath);
  if (!realDoc.startsWith(realDir + path.sep)) {
    throw new Error("Bundle document leaves bundle directory");
  }
  const fileStream = fs.createReadStream(realDoc);
  const hasher = createHash("sha256");
  fileStream.on("data", (chunk) => {
    hasher.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  const gunzip = zlib.createGunzip();
  fileStream.on("error", (err) => gunzip.destroy(err));
  const stream = fileStream.pipe(gunzip);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let completed = false;
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      const parsed: unknown = JSON.parse(line);
      yield parse(rrwebEventSchema, parsed, "rrweb event");
    }
    completed = true;
  } finally {
    rl.close();
    fileStream.destroy();
    gunzip.destroy();
  }
  if (completed && expectedSha256 !== undefined && hasher.digest("hex") !== expectedSha256) {
    throw new Error(`Replay changed after recording: ${docFileName(docNumber)} digest mismatch`);
  }
}

/** Streams events from `doc-<n>.jsonl.gz` verified against an already-parsed `meta`. */
export async function* streamBundleDocumentFromMeta(
  bundleDir: string,
  meta: BundleMeta,
  docNumber: number,
): AsyncGenerator<RrwebEvent> {
  const docMeta = meta.documents.find((d) => d.n === docNumber);
  const expectedSha256 = expectedDocSha256(meta, docMeta, docNumber);
  yield* streamVerifiedDoc(bundleDir, docNumber, expectedSha256);
}

/** Streams events line-by-line from `doc-<n>.jsonl.gz` without size or event caps, verifying `sha256`. */
export async function* streamBundleDocument(
  bundleDirOrMetaPath: string,
  docNumber: number,
): AsyncGenerator<RrwebEvent> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const meta = await readBundleMeta(source.metaPath);
  yield* streamBundleDocumentFromMeta(source.dir, meta, docNumber);
}

/** Streams every document in a bundle in order, verifying each document's `sha256`. */
export async function* streamBundleDocuments(
  bundleDirOrMetaPath: string,
): AsyncGenerator<{ doc: BundleDocumentMeta; events: AsyncGenerator<RrwebEvent> }> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const meta = await readBundleMeta(source.metaPath);
  for (const doc of meta.documents) {
    yield {
      doc,
      events: streamBundleDocumentFromMeta(source.dir, meta, doc.n),
    };
  }
}

async function readGunzipText(filePath: string): Promise<string> {
  const fileStream = fs.createReadStream(filePath);
  const gunzip = zlib.createGunzip();
  fileStream.on("error", (err) => gunzip.destroy(err));
  const stream = fileStream.pipe(gunzip);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function validateUncappedRecording(raw: unknown): Recording {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.provider !== "rrweb" ||
    !Array.isArray(raw.documents)
  ) {
    throw new Error("Invalid rrweb recording");
  }
  const documents: ReplayDocument[] = [];
  for (const doc of raw.documents) {
    if (!isRecord(doc) || typeof doc.documentId !== "string" || !Array.isArray(doc.events)) {
      throw new Error("Invalid rrweb document");
    }
    const events: RrwebEvent[] = doc.events.map((e) => parse(rrwebEventSchema, e, "rrweb event"));
    documents.push({
      documentId: doc.documentId,
      ...(typeof doc.pageId === "string" ? { pageId: doc.pageId } : {}),
      url: typeof doc.url === "string" ? doc.url : "",
      events,
      ...(typeof doc.truncated === "boolean" ? { truncated: doc.truncated } : {}),
      ...(doc.storageError === null || typeof doc.storageError === "string"
        ? { storageError: doc.storageError }
        : {}),
    });
  }
  return {
    version: 1,
    provider: "rrweb",
    ...(typeof raw.recorderVersion === "string" ? { recorderVersion: raw.recorderVersion } : {}),
    ...(raw.testedIdentity !== undefined
      ? { testedIdentity: parse(identitySchema, raw.testedIdentity, "testedIdentity") }
      : {}),
    ...(typeof raw.runId === "string" ? { runId: raw.runId } : {}),
    ...(typeof raw.caseId === "string" ? { caseId: raw.caseId } : {}),
    source: typeof raw.source === "string" ? raw.source : "manual",
    ...(typeof raw.testedCommit === "string" ? { testedCommit: raw.testedCommit } : {}),
    documents,
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
    ...(Array.isArray(raw.missingPages)
      ? { missingPages: raw.missingPages.filter((p): p is string => typeof p === "string") }
      : {}),
  };
}

/** Reads a `Recording` from an already-validated `BundleMeta`, verifying every document digest. */
export async function readBundleRecordingFromMeta(
  bundleDir: string,
  meta: BundleMeta,
): Promise<Recording> {
  const documents: ReplayDocument[] = [];
  for (const doc of meta.documents) {
    const events: RrwebEvent[] = [];
    for await (const event of streamBundleDocumentFromMeta(bundleDir, meta, doc.n)) {
      events.push(event);
    }
    documents.push({
      documentId: doc.documentId,
      ...(doc.pageId !== undefined ? { pageId: doc.pageId } : {}),
      url: doc.url,
      events,
      ...(doc.truncated !== undefined ? { truncated: doc.truncated } : {}),
      ...(doc.storageError !== undefined ? { storageError: doc.storageError } : {}),
    });
  }
  return {
    version: 1,
    provider: "rrweb",
    ...(meta.recorderVersion !== undefined ? { recorderVersion: meta.recorderVersion } : {}),
    ...(meta.testedIdentity !== undefined ? { testedIdentity: meta.testedIdentity } : {}),
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    caseId: meta.case,
    source: meta.source,
    ...(meta.testedCommit !== undefined ? { testedCommit: meta.testedCommit } : {}),
    documents,
    ...(meta.status === "truncated" || documents.some((d) => Boolean(d.truncated))
      ? { truncated: true }
      : {}),
    ...(meta.missingPages ? { missingPages: meta.missingPages } : {}),
    ...(meta.captureErrors?.length ? { captureErrors: meta.captureErrors } : {}),
  };
}

/**
 * Reads a recording from either a streaming bundle (`meta.json` + `doc-*.jsonl.gz`) or
 * a legacy `.json` / `.json.gz` file through `node:zlib` streaming.
 */
export async function readBundleAsRecording(
  sourcePath: string,
  { sha256, within }: { sha256?: string; within?: string } = {},
): Promise<Recording> {
  const resolved = path.resolve(sourcePath);
  if (within) {
    const realWithin = await fsp.realpath(within);
    const realTarget = await fsp.realpath(resolved);
    if (realTarget !== realWithin && !realTarget.startsWith(realWithin + path.sep)) {
      throw new Error("Recording changed or leaves the bundle");
    }
  }
  const source = await resolveBundleSource(resolved);
  if (source.kind === "bundle") {
    const metaBytes = await fsp.readFile(source.metaPath);
    if (sha256 && digest(metaBytes) !== sha256) {
      throw new Error("Replay changed after recording");
    }
    const meta = parse(bundleMetaSchema, JSON.parse(metaBytes.toString("utf8")), "bundle meta.json");
    return readBundleRecordingFromMeta(source.dir, meta);
  }
  if (sha256) {
    const bytes = await fsp.readFile(source.filePath);
    if (digest(bytes) !== sha256) throw new Error("Replay changed after recording");
  }
  const text = source.filePath.endsWith(".gz")
    ? await readGunzipText(source.filePath)
    : await fsp.readFile(source.filePath, "utf8");
  const parsed: unknown = JSON.parse(text);
  return validateUncappedRecording(parsed);
}

/** Copies a bundle into `destDir` while preserving compressed `doc-<n>.jsonl.gz` streams. */
export async function copyBundle(
  srcDirOrMetaPath: string,
  destDir: string,
  patch: { requirement?: string; expected?: string; outcome?: string } = {},
): Promise<{ meta: BundleMeta; metaBytes: Buffer }> {
  const source = await resolveBundleSource(srcDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${srcDirOrMetaPath}`);
  }
  const meta = await readBundleMeta(source.metaPath);
  const resolvedDest = path.resolve(destDir);
  await fsp.mkdir(resolvedDest, { recursive: true, mode: 0o700 });
  const sameDir = (await fsp.realpath(source.dir)) === (await fsp.realpath(resolvedDest));
  for (const doc of meta.documents) {
    const name = docFileName(doc.n);
    const srcDocPath = path.join(source.dir, name);
    const expectedSha = expectedDocSha256(meta, doc, doc.n);
    if (expectedSha !== undefined && (await digestFile(srcDocPath)) !== expectedSha) {
      throw new Error(`Replay changed after recording: ${name} digest mismatch`);
    }
    if (!sameDir) {
      await fsp.copyFile(srcDocPath, path.join(resolvedDest, name));
      await fsp.chmod(path.join(resolvedDest, name), 0o600);
    }
  }
  const updated: BundleMeta = {
    ...meta,
    ...(patch.requirement !== undefined ? { requirement: patch.requirement } : {}),
    ...(patch.expected !== undefined ? { expected: patch.expected } : {}),
    ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}),
  };
  await writeJSON(path.join(resolvedDest, "meta.json"), updated);
  const metaBytes = await fsp.readFile(path.join(resolvedDest, "meta.json"));
  return { meta: updated, metaBytes };
}

/** Writes an existing in-memory `Recording` as a streaming gzip JSONL bundle. */
export async function writeBundleFromRecording(
  recording: Recording,
  outDir: string,
  details: {
    caseId?: string;
    requirement?: string;
    expected?: string;
    outcome?: string;
    bypassCSP?: boolean;
  } = {},
): Promise<BundleMeta> {
  const writer = await openBundleWriter(outDir, {
    caseId: details.caseId ?? recording.caseId ?? "manual",
    ...(recording.runId !== undefined ? { runId: recording.runId } : {}),
    source: recording.source === "automated" ? "automated" : "manual",
    ...(recording.testedCommit !== undefined ? { testedCommit: recording.testedCommit } : {}),
    ...(recording.testedIdentity !== undefined
      ? { testedIdentity: recording.testedIdentity }
      : {}),
    ...(recording.recorderVersion !== undefined
      ? { recorderVersion: recording.recorderVersion }
      : {}),
    ...(details.bypassCSP !== undefined ? { bypassCSP: details.bypassCSP } : {}),
  });
  const storageErrors: Record<string, string> = {};
  for (const doc of recording.documents) {
    const ndjson = doc.events.map((e) => JSON.stringify(e)).join("\n");
    const firstTs = doc.events[0]?.timestamp;
    const lastTs = doc.events.at(-1)?.timestamp;
    const hasSnapshot = doc.events.some((e) => e.type === 2);
    const hasEnd = doc.events.some((e) => markerKind(e) === "end");
    await writer.appendBatch({
      documentId: doc.documentId,
      ...(doc.pageId !== undefined ? { pageId: doc.pageId } : {}),
      url: doc.url ?? "",
      ndjson: ndjson ? `${ndjson}\n` : "",
      count: doc.events.length,
      ...(firstTs !== undefined ? { firstTs } : {}),
      ...(lastTs !== undefined ? { lastTs } : {}),
      hasSnapshot,
      hasEnd,
      final: true,
    });
    if (doc.storageError) {
      storageErrors[doc.documentId] = doc.storageError;
    }
  }
  return writer.finalize({
    ...(recording.missingPages?.length ? { missingPages: recording.missingPages } : {}),
    ...(Object.keys(storageErrors).length ? { storageErrors } : {}),
    ...(details.requirement !== undefined ? { requirement: details.requirement } : {}),
    ...(details.expected !== undefined ? { expected: details.expected } : {}),
    ...(details.outcome !== undefined ? { outcome: details.outcome } : {}),
  });
}

/** Builds a bounded 32KB text timeline by streaming `doc-<n>.jsonl.gz` events from `bundle.ts`. */
export async function readableTimelineFromBundle(
  bundleDirOrMetaPath: string,
  {
    requirement,
    expected,
    outcome,
  }: { requirement?: string; expected?: string; outcome?: string } = {},
): Promise<string> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const meta = await readBundleMeta(source.metaPath);
  const lines = [
    `Replay ${meta.runId || "manual"} / ${meta.case || "manual"}`,
    `Source: ${meta.source}; build: ${meta.testedCommit || "unknown"}; rrweb: ${meta.recorderVersion || "unknown"}`,
    ...(meta.testedIdentity?.dirty
      ? [`Local candidate; working diff: ${meta.testedIdentity.diffHash}`]
      : []),
    ...(requirement
      ? [`Requirement: ${requirement}`, `Expected: ${expected}`, `Outcome: ${outcome}`]
      : []),
    "Observed evidence follows. Missing data is unknown; a replay does not establish the code-level cause.",
  ];
  const markers: Array<{ label: string; timestamp: number; payload: unknown }> = [];
  let start: number | undefined;

  for (const doc of meta.documents) {
    const label = doc.pageId || `document-${doc.n}`;
    for await (const event of streamBundleDocumentFromMeta(source.dir, meta, doc.n)) {
      if (start === undefined || event.timestamp < start) start = event.timestamp;
      if (isMarker(event)) {
        markers.push({ label, timestamp: event.timestamp, payload: event.data.payload });
      }
    }
  }

  markers.sort((a, b) => a.timestamp - b.timestamp);
  const base = start ?? 0;
  let used = lines.join("\n").length;
  let limited = false;
  for (const item of markers) {
    const line = `${((item.timestamp - base) / 1000).toFixed(3)}s [${item.label}] ${JSON.stringify(item.payload)}`;
    if (used + line.length > 32_000) {
      limited = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (limited) lines.push("[Timeline limited to 32KB; inspect raw replay for remaining events.]");
  for (const doc of meta.documents) {
    if (!doc.hasSnapshot) lines.push(`[document-${doc.n}: missing full DOM snapshot]`);
    if (!doc.hasEnd) {
      lines.push(`[document-${doc.n}: final flush not observed; end may be missing]`);
    }
    if (doc.truncated || doc.storageError) {
      lines.push(`[document-${doc.n}: ${doc.storageError || "capture limit reached"}]`);
    }
  }
  if (meta.status === "truncated" || meta.missingPages?.length) {
    lines.push(
      `[Partial recording: ${meta.status === "truncated" ? "capture limit reached; " : ""}missing pages: ${(meta.missingPages || []).join(", ")}]`,
    );
  }
  if (meta.captureErrors?.length) {
    lines.push(`[Capture errors: ${meta.captureErrors.join("; ")}]`);
  }
  return lines.join("\n") + "\n";
}

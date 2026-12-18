import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { writeJSON } from "./fsutil.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  blobPayloadSchema,
  bundleDocumentMetaSchema,
  bundleMetaSchema,
  bundleStatusSchema,
  harArchiveSchema,
  legacyRecordingSchema,
  parse,
  rrwebEventSchema,
  type BundleDocumentMeta,
  type BundleMeta,
  type BundleStatus,
  type HarArchive,
  type HarContent,
  type Identity,
  type Recording,
  type ReplayDocument,
  type ResultCaseEntry,
  type ResultJson,
  type RrwebEvent,
} from "./schemas.ts";
import { errorMessage, isRecord } from "./util.ts";

export {
  bundleDocumentMetaSchema,
  bundleMetaSchema,
  bundleStatusSchema,
  type BundleDocumentMeta,
  type BundleMeta,
  type BundleStatus,
};

export const DEFAULT_BUNDLE_MAX_BYTES = 1024 * 1024 * 1024;
export const BATCH_FLUSH_MS = 100;
export const BATCH_FLUSH_BYTES = 256 * 1024;
export const BUNDLE_HAR_FILE = "network.har";
export const BUNDLE_BLOBS_DIR = "blobs";

const HAR_BODY_FILE_RE = /^([a-f0-9]{40})(?:\.[^\\/]+)?$/i;
const BLOB_SHA256_RE = /^[a-f0-9]{64}$/;

export function bundleHarPath(bundleDir: string): string {
  return path.join(bundleDir, BUNDLE_HAR_FILE);
}

export function bundleBlobsDir(bundleDir: string): string {
  return path.join(bundleDir, BUNDLE_BLOBS_DIR);
}

export interface VerifiedBundleHar {
  dir: string;
  harPath: string;
  archive: HarArchive;
  bodyFiles: string[];
}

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
  saveBlob(bytes: Uint8Array): Promise<{ sha256: string; truncated: boolean; atMs?: number }>;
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

const sha1Digest = (data: string | Uint8Array): string =>
  createHash("sha1").update(data).digest("hex");

async function digestFileWith(filePath: string, algorithm: "sha1" | "sha256"): Promise<string> {
  const hasher = createHash(algorithm);
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hasher.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return hasher.digest("hex");
}

async function digestFile(filePath: string): Promise<string> {
  return digestFileWith(filePath, "sha256");
}

async function assertContainedFile(
  bundleDir: string,
  targetPath: string,
  what: string,
): Promise<string> {
  const realDir = await fsp.realpath(bundleDir);
  const realTarget = await fsp.realpath(targetPath);
  if (!realTarget.startsWith(realDir + path.sep)) {
    throw new Error(`${what} leaves bundle directory`);
  }
  return realTarget;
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
  const savedBlobs = new Set<string>();
  let compressedBytes = 0;
  let blobBytes = 0;
  let status: BundleStatus = "recording";
  let atMs: number | undefined;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  const totalBytes = (): number => compressedBytes + blobBytes;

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

        if (totalBytes() >= maxBytes) {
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

        if (totalBytes() > maxBytes) {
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
    saveBlob(bytes) {
      return enqueue(async () => {
        const sha256 = digest(bytes);
        if (closed || status === "truncated" || status === "error") {
          return {
            sha256,
            truncated: status === "truncated" || status === "error",
            ...(atMs !== undefined ? { atMs } : {}),
          };
        }
        if (savedBlobs.has(sha256)) {
          return { sha256, truncated: false };
        }
        if (totalBytes() + bytes.length > maxBytes) {
          status = "truncated";
          atMs = Date.now();
          await closeAllStreams();
          await writeJSON(metaPath, currentMeta());
          return { sha256, truncated: true, atMs };
        }
        const blobsDir = bundleBlobsDir(resolvedDir);
        await fsp.mkdir(blobsDir, { recursive: true, mode: 0o700 });
        const dest = path.join(blobsDir, sha256);
        const tmp = path.join(
          blobsDir,
          `.tmp-${sha256}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        );
        await fsp.writeFile(tmp, bytes, { mode: 0o600 });
        try {
          await fsp.chmod(tmp, 0o600);
          await fsp.rename(tmp, dest);
        } catch (err) {
          await fsp.unlink(tmp).catch((unlinkErr: unknown) => {
            if (!isRecord(unlinkErr) || unlinkErr.code !== "ENOENT") {
              recordFailure(`Blob temp cleanup failed: ${errorMessage(unlinkErr)}`);
            }
          });
          throw err;
        }
        savedBlobs.add(sha256);
        blobBytes += bytes.length;
        return { sha256, truncated: false };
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

/** Derives the default case id or file stem from a `.json` or `.json.gz` recording path. */
export function caseIdFromFile(filePath: string): string {
  return path.basename(filePath).replace(/\.json(\.gz)?$/i, "");
}

function expectedHarBodySha1(fileName: string): string {
  if (!fileName || /[\\/]/.test(fileName)) {
    throw new Error(`Invalid HAR body filename: ${fileName}`);
  }
  const match = HAR_BODY_FILE_RE.exec(fileName);
  const sha1 = match?.[1]?.toLowerCase();
  if (!sha1) {
    throw new Error(`Invalid HAR body filename (expected sha1 stem): ${fileName}`);
  }
  return sha1;
}

async function verifyHarBodyFile(bundleDir: string, fileName: string): Promise<string> {
  const expectedSha1 = expectedHarBodySha1(fileName);
  const targetPath = path.join(bundleDir, fileName);
  let realTarget: string;
  try {
    realTarget = await assertContainedFile(bundleDir, targetPath, `HAR body ${fileName}`);
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") {
      throw new Error(`Replay changed after recording: missing HAR body ${fileName}`, {
        cause: error,
      });
    }
    throw error;
  }
  const actualSha1 = await digestFileWith(realTarget, "sha1");
  if (actualSha1 !== expectedSha1) {
    throw new Error(`Replay changed after recording: HAR body ${fileName} digest mismatch`);
  }
  return realTarget;
}

/** Reads and verifies `network.har` and every sha1-named body file in the case directory, or returns null when absent. */
export async function readBundleHar(
  bundleDirOrMetaPath: string,
): Promise<VerifiedBundleHar | null> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const harPath = bundleHarPath(source.dir);
  let rawText: string;
  try {
    await assertContainedFile(source.dir, harPath, "Bundle network.har");
    rawText = await fsp.readFile(harPath, "utf8");
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(rawText);
  const archive = parse(harArchiveSchema, parsed, "bundle network.har");
  const bodyFiles = new Set<string>();
  for (const entry of archive.log.entries) {
    const respFile = entry.response.content?._file;
    if (respFile !== undefined) bodyFiles.add(respFile);
    const reqFile = entry.request.postData?._file;
    if (reqFile !== undefined) bodyFiles.add(reqFile);
  }
  const verifiedFiles = [...bodyFiles].sort();
  for (const fileName of verifiedFiles) {
    await verifyHarBodyFile(source.dir, fileName);
  }
  return {
    dir: source.dir,
    harPath,
    archive,
    bodyFiles: verifiedFiles,
  };
}

/** Reads and verifies a single HAR content payload (from sha1 sidecar file or inline text). */
export async function readHarContentBuffer(
  bundleDir: string,
  content: HarContent | undefined,
): Promise<Buffer> {
  if (!content) return Buffer.alloc(0);
  if (content._file !== undefined) {
    const expectedSha1 = expectedHarBodySha1(content._file);
    let realTarget: string;
    try {
      realTarget = await assertContainedFile(
        bundleDir,
        path.join(bundleDir, content._file),
        `HAR body ${content._file}`,
      );
    } catch (error: unknown) {
      if (isRecord(error) && error.code === "ENOENT") {
        throw new Error(`Replay changed after recording: missing HAR body ${content._file}`, {
          cause: error,
        });
      }
      throw error;
    }
    const bytes = await fsp.readFile(realTarget);
    if (sha1Digest(bytes) !== expectedSha1) {
      throw new Error(`Replay changed after recording: HAR body ${content._file} digest mismatch`);
    }
    return bytes;
  }
  if (content.text !== undefined) {
    return Buffer.from(content.text, content.encoding === "base64" ? "base64" : "utf8");
  }
  return Buffer.alloc(0);
}

/** Collects `sha256 -> mimeType` mappings from `ui-verify` `blob` custom events. */
export function collectBlobTypes(
  events: Iterable<RrwebEvent>,
  target: Map<string, string> = new Map(),
): Map<string, string> {
  for (const event of events) {
    if (!isMarker(event)) continue;
    const parsed = blobPayloadSchema.safeParse(event.data.payload);
    if (!parsed.success) continue;
    if (!target.has(parsed.data.sha256)) {
      target.set(parsed.data.sha256, parsed.data.type);
    }
  }
  return target;
}

/** Reads and sha256-verifies `blobs/<sha256>` sidecar files in a bundle directory. */
export async function readBundleBlobs(
  bundleDirOrMetaPath: string,
  expectedSha256s: Iterable<string> = [],
): Promise<Map<string, Buffer>> {
  const source = await resolveBundleSource(bundleDirOrMetaPath);
  if (source.kind !== "bundle") {
    throw new Error(`Expected a bundle directory or meta.json: ${bundleDirOrMetaPath}`);
  }
  const expected = [...expectedSha256s];
  for (const sha of expected) {
    if (!BLOB_SHA256_RE.test(sha)) {
      throw new Error(`Invalid blob sha256: ${sha}`);
    }
  }

  const blobsDir = bundleBlobsDir(source.dir);
  const blobs = new Map<string, Buffer>();
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = await fsp.readdir(blobsDir, { withFileTypes: true });
    await assertContainedFile(source.dir, blobsDir, "Bundle blobs directory");
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") {
      if (expected.length > 0) {
        throw new Error(`Replay changed after recording: missing blob ${expected[0]}`, {
          cause: error,
        });
      }
      return blobs;
    }
    throw error;
  }

  for (const entry of dirEntries) {
    if (!BLOB_SHA256_RE.test(entry.name)) {
      throw new Error(`Invalid bundle blob filename: ${entry.name}`);
    }
    const realTarget = await assertContainedFile(
      blobsDir,
      path.join(blobsDir, entry.name),
      `Blob ${entry.name}`,
    );
    const bytes = await fsp.readFile(realTarget);
    if (digest(bytes) !== entry.name) {
      throw new Error(`Replay changed after recording: blob ${entry.name} digest mismatch`);
    }
    blobs.set(entry.name, bytes);
  }

  for (const sha of expected) {
    if (!blobs.has(sha)) {
      throw new Error(`Replay changed after recording: missing blob ${sha}`);
    }
  }
  return blobs;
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
  return parse(legacyRecordingSchema, raw, "rrweb recording");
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
    await readBundleHar(source.dir);
    const recording = await readBundleRecordingFromMeta(source.dir, meta);
    const expectedBlobTypes = new Map<string, string>();
    for (const doc of recording.documents) {
      collectBlobTypes(doc.events, expectedBlobTypes);
    }
    await readBundleBlobs(source.dir, expectedBlobTypes.keys());
    return recording;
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
  const expectedBlobTypes = new Map<string, string>();
  for (const doc of meta.documents) {
    const name = docFileName(doc.n);
    const srcDocPath = path.join(source.dir, name);
    const expectedSha = expectedDocSha256(meta, doc, doc.n);
    if (expectedSha !== undefined && (await digestFile(srcDocPath)) !== expectedSha) {
      throw new Error(`Replay changed after recording: ${name} digest mismatch`);
    }
    for await (const ev of streamBundleDocumentFromMeta(source.dir, meta, doc.n)) {
      collectBlobTypes([ev], expectedBlobTypes);
    }
    if (!sameDir) {
      await fsp.copyFile(srcDocPath, path.join(resolvedDest, name));
      await fsp.chmod(path.join(resolvedDest, name), 0o600);
    }
  }
  const verifiedHar = await readBundleHar(source.dir);
  if (verifiedHar && !sameDir) {
    const destHar = bundleHarPath(resolvedDest);
    await fsp.copyFile(verifiedHar.harPath, destHar);
    await fsp.chmod(destHar, 0o600);
    for (const fileName of verifiedHar.bodyFiles) {
      const destBody = path.join(resolvedDest, fileName);
      await fsp.copyFile(path.join(source.dir, fileName), destBody);
      await fsp.chmod(destBody, 0o600);
    }
  }
  const verifiedBlobs = await readBundleBlobs(source.dir, expectedBlobTypes.keys());
  if (!sameDir && verifiedBlobs.size > 0) {
    const destBlobsDir = bundleBlobsDir(resolvedDest);
    await fsp.mkdir(destBlobsDir, { recursive: true, mode: 0o700 });
    for (const [sha, bytes] of verifiedBlobs) {
      const destBlob = path.join(destBlobsDir, sha);
      await fsp.writeFile(destBlob, bytes, { mode: 0o600 });
      await fsp.chmod(destBlob, 0o600);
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

export interface CheckBundleInfo {
  status: string;
  bytes: number;
  atMs?: number;
  captureErrors: string[];
}

export function buildCaseReplay(options: {
  bundleDir: string;
  runDir: string;
  meta: BundleMeta;
  metaBytes: Uint8Array;
}): {
  bundleInfo: CheckBundleInfo;
  evidenceStatus: "complete-per-page" | "incomplete";
  replay: NonNullable<ResultCaseEntry["replay"]>;
} {
  const { bundleDir, runDir, meta, metaBytes } = options;
  const bytes = meta.documents.reduce((sum, d) => sum + d.bytes, 0);
  const events = meta.documents.reduce((sum, d) => sum + d.events, 0);
  return {
    bundleInfo: {
      status: meta.status,
      bytes,
      atMs: meta.atMs,
      captureErrors: meta.captureErrors ?? [],
    },
    evidenceStatus: meta.status === "recorded" ? "complete-per-page" : "incomplete",
    replay: {
      provider: "rrweb",
      status: meta.status,
      ...(meta.atMs !== undefined ? { atMs: meta.atMs } : {}),
      documents: meta.documents.length,
      events,
      bytes,
      files: { bundle: path.relative(runDir, path.join(bundleDir, "meta.json")) },
      sha256: { bundle: digest(metaBytes) },
    },
  };
}

export function buildResultPayload(options: {
  runId: string;
  runDir: string;
  root: string;
  startedAt: string;
  finishedAt?: string;
  identity: Identity;
  testFiles: Record<string, string>;
  playwrightVersion: string;
  rrwebVersion: string;
  executionStatus: "passed" | "incomplete-or-failed" | "unverified";
  evidenceStatus?: "complete-per-page" | "incomplete";
  counts: { passed: number; failed: number; skipped: number };
  cases: ResultCaseEntry[];
}): ResultJson {
  return {
    version: 1,
    id: options.runId,
    runDir: options.runDir,
    root: options.root,
    startedAt: options.startedAt,
    finishedAt: options.finishedAt ?? new Date().toISOString(),
    identity: options.identity,
    testFiles: options.testFiles,
    runtime: {
      toolkit: "0.1.0",
      node: process.version,
      playwright: options.playwrightVersion,
      rrweb: options.rrwebVersion,
      browser: "chromium",
    },
    executionStatus: options.executionStatus,
    evidenceStatus:
      options.evidenceStatus ??
      (options.cases.every((c) => c.evidenceStatus !== "incomplete")
        ? "complete-per-page"
        : "incomplete"),
    planned: options.cases.length,
    counts: options.counts,
    cases: options.cases,
    publicationStatus: "not-published",
  };
}

export async function writeResult(
  options: Parameters<typeof buildResultPayload>[0],
): Promise<void> {
  await writeJSON(path.join(options.runDir, "result.json"), buildResultPayload(options));
}

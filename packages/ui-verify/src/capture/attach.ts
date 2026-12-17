import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestInfo } from "@playwright/test";
import {
  DEFAULT_BUNDLE_MAX_BYTES,
  openBundleWriter,
  readBundleAsRecording,
  type BundleMeta,
  type BundleWriter,
} from "../bundle.ts";
import type { ReplayBatchPayload } from "../globals.d.ts";
import { rrwebAssets } from "../project.ts";
import { boolean, errorMessage, integer, number, object, optional, string } from "../schema.ts";
import {
  isRecord,
  type Identity,
  type RecorderOptions,
  type Recording,
  type ReplayConfig,
  type ReplayDocument,
  type ReplayOptions,
} from "../types.ts";
import { installRecorder } from "./recorder.ts";

let cachedRecorderBundle: string | undefined;

async function recorderScript(): Promise<string> {
  if (cachedRecorderBundle) return cachedRecorderBundle;
  const assets = rrwebAssets();
  const notices = await fs.readFile(assets.notices, "utf8");
  const umd = await fs.readFile(assets.scriptPath, "utf8");
  cachedRecorderBundle = `/*! ${notices} */\n${umd}`;
  return cachedRecorderBundle;
}

/** Validates and normalizes replay configuration from capture options. */
export function replayConfig(value: unknown): ReplayConfig | null {
  if (value === undefined) return null;
  if (!isRecord(value) || value.provider !== "rrweb" || Boolean(value.projectUrl)) {
    throw new Error("replay.provider must be rrweb; no dashboard/project URL is needed");
  }
  if (value.showInputValues !== undefined) {
    throw new Error("replay.showInputValues has been removed; recordings are always unmasked");
  }
  const maxBytes = value.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  if (
    typeof maxBytes !== "number" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 100_000 ||
    maxBytes > DEFAULT_BUNDLE_MAX_BYTES
  ) {
    throw new Error("replay.maxBytes must be 100KB-1GiB compressed per case");
  }
  return { provider: "rrweb", maxBytes };
}

const replayBatchMessageSchema = object({
  documentId: string,
  url: string,
  ndjson: string,
  count: integer,
  firstTs: optional(number),
  lastTs: optional(number),
  hasSnapshot: optional(boolean),
  hasEnd: optional(boolean),
  final: optional(boolean),
});

export interface ReplayPageLike {
  mainFrame(): unknown;
  evaluate<R>(fn: () => R): Promise<R>;
}

export interface ReplayBrowserContext {
  on(event: "page", listener: (page: ReplayPageLike) => void): unknown;
  exposeBinding(
    name: string,
    callback: (source: { page: ReplayPageLike; frame: unknown }, arg: unknown) => unknown,
  ): Promise<unknown>;
  addInitScript(script: { content: string }): Promise<unknown>;
  pages(): ReplayPageLike[];
}

export interface ObserveReplayIdentity {
  runId?: string;
  caseId?: string;
  testId?: string;
  contextId?: string;
  source?: "automated" | "manual";
  testedIdentity?: Identity;
  head?: string;
  bypassCSP?: boolean;
  bundle?: BundleWriter;
  bundleDir?: string;
}

export interface StopCaptureOptions {
  skipPageEvaluate?: boolean;
}

/** Attaches automated unmasked streamed rrweb capture and semantic checkpoints to a Playwright context. */
export async function observeReplay(
  context: ReplayBrowserContext,
  testInfo: Pick<TestInfo, "title">,
  options: ReplayOptions | undefined,
  identity: ObserveReplayIdentity = {},
): Promise<(stopOptions?: StopCaptureOptions) => Promise<Recording>> {
  const assets = rrwebAssets();
  const config = replayConfig(options);
  if (!config) throw new Error("replay configuration is required");
  const runId = identity.runId ?? process.env.UI_VERIFY_RUN_ID ?? "standalone";
  const caseId = identity.caseId ?? (testInfo.title || "unlabelled");
  const source = identity.source ?? "automated";

  let ownedTempDir: string | undefined;
  const writer =
    identity.bundle ??
    (await (async () => {
      const targetDir =
        identity.bundleDir ??
        (ownedTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bundle-")));
      return openBundleWriter(targetDir, {
        caseId,
        ...(identity.testId !== undefined ? { testId: identity.testId } : {}),
        runId,
        source,
        testedCommit: identity.head || "unknown",
        ...(identity.testedIdentity !== undefined
          ? { testedIdentity: identity.testedIdentity }
          : {}),
        recorderVersion: assets.version,
        ...(identity.bypassCSP !== undefined ? { bypassCSP: identity.bypassCSP } : {}),
        maxBytes: config.maxBytes,
      });
    })());

  const pages = new Map<ReplayPageLike, string>();
  const recordedDocPages = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  let truncated = false;

  const pageId = (page: ReplayPageLike) => {
    const existing = pages.get(page);
    if (existing) return existing;
    const assigned = `${identity.contextId ?? "context-1"}-page-${pages.size + 1}`;
    pages.set(page, assigned);
    return assigned;
  };
  context.on("page", (page) => {
    void pageId(page);
  });

  const recordFailure = async (message: string, atMs?: number) => {
    truncated = true;
    await writer.fail(message, atMs);
    return { truncated: true, ...(atMs !== undefined ? { atMs } : {}) };
  };

  await context.exposeBinding(
    "__uiVerifyReplayBatch",
    async ({ page, frame }, value: unknown) => {
      if (frame !== page.mainFrame()) {
        return { truncated };
      }
      const task = (async () => {
        const batchIssue = replayBatchMessageSchema.issue(value, "batch");
        if (batchIssue !== null || !replayBatchMessageSchema.is(value)) {
          return recordFailure(`Invalid replay batch: ${batchIssue ?? "schema mismatch"}`);
        }
        if (!/^[\da-f-]{36}$/.test(value.documentId)) {
          return recordFailure(`Invalid replay documentId: ${value.documentId}`);
        }
        const assignedPage = pageId(page);
        recordedDocPages.add(assignedPage);
        const batch: ReplayBatchPayload = value;
        try {
          const res = await writer.appendBatch({
            documentId: batch.documentId,
            pageId: assignedPage,
            url: batch.url,
            ndjson: batch.ndjson,
            count: batch.count,
            ...(batch.firstTs !== undefined ? { firstTs: batch.firstTs } : {}),
            ...(batch.lastTs !== undefined ? { lastTs: batch.lastTs } : {}),
            ...(batch.hasSnapshot !== undefined ? { hasSnapshot: batch.hasSnapshot } : {}),
            ...(batch.hasEnd !== undefined ? { hasEnd: batch.hasEnd } : {}),
            ...(batch.final ? { final: true } : {}),
          });
          if (res.truncated) truncated = true;
          return res;
        } catch (error) {
          const atMs = batch.lastTs ?? batch.firstTs ?? Date.now();
          return recordFailure(`Replay batch failed: ${errorMessage(error)}`, atMs);
        }
      })();
      inFlight.add(task);
      try {
        return await task;
      } finally {
        inFlight.delete(task);
      }
    },
  );

  const recorderOptions: RecorderOptions = {
    recorderVersion: assets.version,
    testedIdentity: identity.testedIdentity,
    source,
    runId,
    caseId,
    testedCommit: identity.head,
  };
  await context.addInitScript({
    content: `${await recorderScript()}\n;(${installRecorder.toString()})(${JSON.stringify(recorderOptions)});`,
  });

  return async (stopOptions: StopCaptureOptions = {}) => {
    const final = stopOptions.skipPageEvaluate
      ? []
      : await Promise.all(
          context.pages().map(async (page) => {
            try {
              return await page.evaluate(() => window.uiVerifyReplay?.stop());
            } catch (error) {
              await recordFailure(`Browser stop failed: ${errorMessage(error)}`, Date.now());
              return null;
            }
          }),
        );
    await Promise.all([...inFlight]);
    for (const doc of final) {
      if (doc?.deliveryError) {
        await recordFailure(`Browser batch delivery error: ${doc.deliveryError}`, Date.now());
      }
    }
    truncated ||= final.some((doc) => Boolean(doc?.truncated));
    const missingPages = [...pages.values()].filter((id) => !recordedDocPages.has(id));
    if (identity.bundle) {
      const meta = writer.meta();
      const documents: ReplayDocument[] = meta.documents.map((d) => ({
        documentId: d.documentId,
        ...(d.pageId !== undefined ? { pageId: d.pageId } : {}),
        url: d.url,
        events: [],
        ...(d.truncated ? { truncated: d.truncated } : {}),
      }));
      return {
        version: 1,
        provider: "rrweb",
        recorderVersion: assets.version,
        testedIdentity: identity.testedIdentity,
        runId,
        caseId,
        source,
        testedCommit: identity.head || "unknown",
        documents,
        truncated: truncated || meta.status === "truncated",
        missingPages,
        ...(meta.captureErrors?.length ? { captureErrors: meta.captureErrors } : {}),
      };
    }
    try {
      await writer.finalize({ missingPages, ...(truncated ? { truncated: true } : {}) });
      return await readBundleAsRecording(writer.dir);
    } finally {
      if (ownedTempDir) {
        await fs.rm(ownedTempDir, { recursive: true, force: true });
      }
    }
  };
}

export interface AttachCaptureOptions {
  bundleDir: string;
  caseId: string;
  testId?: string;
  runId?: string;
  source?: "automated" | "manual";
  head?: string;
  testedIdentity?: Identity;
  bypassCSP?: boolean;
  maxBytes?: number;
}

export interface AttachedCapture {
  readonly dir: string;
  readonly metaPath: string;
  stop(options?: StopCaptureOptions): Promise<BundleMeta>;
}

/** Attaches recording to a Playwright context and finalizes a streaming bundle on stop. */
export async function attachCapture(
  context: ReplayBrowserContext,
  options: AttachCaptureOptions,
): Promise<AttachedCapture> {
  const assets = rrwebAssets();
  const maxBytes = options.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  const writer = await openBundleWriter(options.bundleDir, {
    caseId: options.caseId,
    ...(options.testId !== undefined ? { testId: options.testId } : {}),
    runId: options.runId ?? "standalone",
    source: options.source ?? "automated",
    testedCommit: options.head || "unknown",
    ...(options.testedIdentity !== undefined ? { testedIdentity: options.testedIdentity } : {}),
    recorderVersion: assets.version,
    ...(options.bypassCSP !== undefined ? { bypassCSP: options.bypassCSP } : {}),
    maxBytes,
  });

  const stopObserve = await observeReplay(
    context,
    { title: options.caseId },
    { provider: "rrweb", maxBytes },
    {
      bundle: writer,
      caseId: options.caseId,
      testId: options.testId,
      runId: options.runId,
      source: options.source,
      head: options.head,
      testedIdentity: options.testedIdentity,
      bypassCSP: options.bypassCSP,
    },
  );

  return {
    dir: writer.dir,
    metaPath: writer.metaPath,
    async stop(stopOptions = {}) {
      const recording = await stopObserve(stopOptions);
      return writer.finalize({
        ...(recording.missingPages?.length ? { missingPages: recording.missingPages } : {}),
        ...(recording.truncated ? { truncated: true } : {}),
      });
    },
  };
}

import fs from "node:fs/promises";
import {
  DEFAULT_BUNDLE_MAX_BYTES,
  openBundleWriter,
  type BundleMeta,
} from "../bundle.ts";
import { rrwebAssets } from "../project.ts";
import {
  formatZodIssues,
  replayBatchPayloadSchema,
  replayBlobPayloadSchema,
  type Identity,
  type ReplayBatchPayload,
} from "../schemas.ts";
import { errorMessage } from "../util.ts";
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

export interface StopCaptureOptions {
  skipPageEvaluate?: boolean;
}

export interface AttachedCapture {
  readonly dir: string;
  readonly metaPath: string;
  stop(options?: StopCaptureOptions): Promise<BundleMeta>;
}

/** Attaches automated unmasked streamed rrweb capture and semantic checkpoints to a Playwright context. */
export async function attachCapture(
  context: ReplayBrowserContext,
  options: AttachCaptureOptions,
): Promise<AttachedCapture> {
  const assets = rrwebAssets();
  const maxBytes = options.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  const runId = options.runId ?? process.env.UI_VERIFY_RUN_ID ?? "standalone";
  const source = options.source ?? "automated";

  const writer = await openBundleWriter(options.bundleDir, {
    caseId: options.caseId,
    ...(options.testId !== undefined ? { testId: options.testId } : {}),
    runId,
    source,
    testedCommit: options.head || "unknown",
    ...(options.testedIdentity !== undefined ? { testedIdentity: options.testedIdentity } : {}),
    ...(options.bypassCSP !== undefined ? { bypassCSP: options.bypassCSP } : {}),
    recorderVersion: assets.version,
    maxBytes,
  });

  const pages = new Map<ReplayPageLike, string>();
  const recordedDocPages = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  let truncated = false;

  const pageId = (page: ReplayPageLike) => {
    const existing = pages.get(page);
    if (existing) return existing;
    const assigned = `context-1-page-${pages.size + 1}`;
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
    "__uiVerifyReplayBlob",
    async ({ page, frame }, value: unknown) => {
      if (frame !== page.mainFrame()) {
        return { sha256: "", truncated };
      }
      const task = (async () => {
        const parsedBlob = replayBlobPayloadSchema.safeParse(value);
        if (!parsedBlob.success) {
          const failure = await recordFailure(
            `Invalid replay blob: ${formatZodIssues(parsedBlob.error)}`,
          );
          return { sha256: "", ...failure };
        }
        try {
          const bytes = Buffer.from(parsedBlob.data.dataBase64, "base64");
          const res = await writer.saveBlob(bytes);
          if (res.truncated) truncated = true;
          return res;
        } catch (error) {
          const failure = await recordFailure(
            `Replay blob failed: ${errorMessage(error)}`,
            Date.now(),
          );
          return { sha256: "", ...failure };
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

  await context.exposeBinding(
    "__uiVerifyReplayBatch",
    async ({ page, frame }, value: unknown) => {
      if (frame !== page.mainFrame()) {
        return { truncated };
      }
      const task = (async () => {
        const parsedBatch = replayBatchPayloadSchema.safeParse(value);
        if (!parsedBatch.success) {
          return recordFailure(`Invalid replay batch: ${formatZodIssues(parsedBatch.error)}`);
        }
        const batch: ReplayBatchPayload = parsedBatch.data;
        if (!/^[\da-f-]{36}$/.test(batch.documentId)) {
          return recordFailure(`Invalid replay documentId: ${batch.documentId}`);
        }
        const assignedPage = pageId(page);
        recordedDocPages.add(assignedPage);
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

  await context.addInitScript({
    content: `${await recorderScript()}\n;(${installRecorder.toString()})();`,
  });

  return {
    dir: writer.dir,
    metaPath: writer.metaPath,
    async stop(stopOptions = {}) {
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
      return writer.finalize({
        ...(missingPages.length ? { missingPages } : {}),
        ...(truncated ? { truncated: true } : {}),
      });
    },
  };
}

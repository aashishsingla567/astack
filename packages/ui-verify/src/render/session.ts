import fs from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions } from "@playwright/test";
import {
  bundleMetaSchema,
  readBundleAsRecording,
  resolveBundleSource,
  streamBundleDocumentFromMeta,
} from "../bundle.ts";
import { hash } from "../proc.ts";
import { rrwebAssets } from "../project.ts";
import { EventType, isMarker } from "../rrweb-events.ts";
import {
  metaViewportSchema,
  parse,
  type Recording,
  type ReplayDocument,
  type RrwebEvent,
} from "../schemas.ts";
import { errorMessage, isRecord } from "../util.ts";
import {
  DEFAULT_FPS,
  MAX_FPS,
  MIN_FPS,
  docStreamKey,
  planRunFrames,
  summarizeDocumentTimeline,
  type PlannedCaseDocument,
  type PlannedCaseInput,
  type RenderTiming,
  type RunFramePlan,
} from "./frames.ts";
import {
  DEFAULT_SETTLE_TIMEOUT_MS,
  RENDER_ORIGIN,
  RENDER_PAGE_URL,
  renderPageDocument,
} from "./page.ts";

export interface RenderCaseInput {
  caseId: string;
  outcome: string;
  source: Recording | string;
  sha256?: string;
  within?: string;
}

export interface RenderUnsettledItem {
  frame: number;
  reason: string;
}

export interface PreparedRenderPlan {
  width: number;
  height: number;
  dpr: number;
  contextOptions: Partial<BrowserContextOptions>;
  plan: RunFramePlan;
  docLoaders: Map<string, () => Promise<string>>;
  docEventOffsets: Map<string, number[]>;
}

export interface RenderSessionResult {
  frames: number;
  reusedFrames: number;
  assetMisses: string[];
  unsettled: RenderUnsettledItem[];
  renderSeconds: number;
}

export interface RenderSessionOptions {
  settleTimeoutMs?: number;
  signal?: AbortSignal;
  /** Extra asset routes, registered ahead of the catch-all abort. */
  installAssetRoutes?: (context: BrowserContext) => Promise<void>;
}

async function assertPathWithin(targetPath: string, within: string): Promise<void> {
  const realWithin = await fs.realpath(within);
  const realTarget = await fs.realpath(targetPath);
  if (realTarget !== realWithin && !realTarget.startsWith(realWithin + path.sep)) {
    throw new Error("Recording changed or leaves the bundle");
  }
}

interface DeviceTracker {
  maxWidth: number;
  maxHeight: number;
  maxDpr: number;
  colorScheme?: "light" | "dark" | "no-preference";
  reducedMotion?: "reduce" | "no-preference";
  forcedColors?: "active" | "none";
  locale?: string;
  timezoneId?: string;
}

function updateViewportMax(tracker: DeviceTracker, raw: unknown): void {
  const parsed = metaViewportSchema.safeParse(raw);
  if (!parsed.success) return;
  if (Number.isFinite(parsed.data.width) && parsed.data.width >= 1) {
    tracker.maxWidth = Math.max(tracker.maxWidth, Math.round(parsed.data.width));
  }
  if (Number.isFinite(parsed.data.height) && parsed.data.height >= 1) {
    tracker.maxHeight = Math.max(tracker.maxHeight, Math.round(parsed.data.height));
  }
}

function updateDeviceFromEvent(tracker: DeviceTracker, event: RrwebEvent): void {
  if (
    event.type === EventType.Meta ||
    (event.type === EventType.IncrementalSnapshot &&
      isRecord(event.data) &&
      event.data.source === 4)
  ) {
    updateViewportMax(tracker, event.data);
    return;
  }
  if (isMarker(event) && isRecord(event.data.payload) && event.data.payload.kind === "device") {
    const payload = event.data.payload;
    if (typeof payload.dpr === "number" && Number.isFinite(payload.dpr) && payload.dpr > 0) {
      tracker.maxDpr = Math.max(tracker.maxDpr, payload.dpr);
    }
    updateViewportMax(tracker, payload.viewport);
    if (
      payload.colorScheme === "light" ||
      payload.colorScheme === "dark" ||
      payload.colorScheme === "no-preference"
    ) {
      tracker.colorScheme = payload.colorScheme;
    }
    if (payload.reducedMotion === "reduce" || payload.reducedMotion === "no-preference") {
      tracker.reducedMotion = payload.reducedMotion;
    }
    if (payload.forcedColors === "active" || payload.forcedColors === "none") {
      tracker.forcedColors = payload.forcedColors;
    }
    if (typeof payload.locale === "string" && payload.locale.length > 0) {
      tracker.locale = payload.locale;
    }
    if (typeof payload.timeZone === "string" && payload.timeZone.length > 0) {
      tracker.timezoneId = payload.timeZone;
    }
  }
}

function assertRecorderVersion(recorderVersion: string | undefined): void {
  const expected = rrwebAssets().version;
  if (recorderVersion !== undefined && recorderVersion !== expected) {
    throw new Error(
      "Replay version mismatch; use the matching pinned rrweb version to import this recording",
    );
  }
}

function serializeDocNdjson(doc: ReplayDocument): string {
  return doc.events.length > 0
    ? `${doc.events.map((e) => JSON.stringify(e)).join("\n")}\n`
    : "";
}

/**
 * Inspects case sources, verifies bundle/recording digests, computes the largest recorded
 * viewport and DPR (with no artificial clamps), and returns the frame plan plus document loaders.
 */
export async function prepareRenderPlan(
  cases: readonly RenderCaseInput[],
  {
    fps = DEFAULT_FPS,
    timing = "skip-idle",
    threshold,
    skipMs,
    endHoldMs,
    cardSeconds,
    signal,
  }: {
    fps?: number;
    timing?: RenderTiming;
    threshold?: number;
    skipMs?: number;
    endHoldMs?: number;
    cardSeconds?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PreparedRenderPlan> {
  if (!Number.isInteger(fps) || fps < MIN_FPS || fps > MAX_FPS) {
    throw new Error(`fps must be an integer (${MIN_FPS}-${MAX_FPS}), got ${fps}`);
  }
  const tracker: DeviceTracker = {
    maxWidth: 0,
    maxHeight: 0,
    maxDpr: 0,
  };
  const docLoaders = new Map<string, () => Promise<string>>();
  const docEventOffsets = new Map<string, number[]>();
  const plannedCases: PlannedCaseInput[] = [];

  for (const [caseIndex, item] of cases.entries()) {
    signal?.throwIfAborted();
    const documents: PlannedCaseDocument[] = [];

    if (typeof item.source !== "string") {
      assertRecorderVersion(item.source.recorderVersion);
      for (const [docIndex, doc] of item.source.documents.entries()) {
        for (const ev of doc.events) {
          updateDeviceFromEvent(tracker, ev);
        }
        const summary = summarizeDocumentTimeline(docIndex, doc.events);
        const key = docStreamKey(caseIndex, item.caseId, docIndex);
        docEventOffsets.set(key, summary.eventOffsets);
        docLoaders.set(key, async () => serializeDocNdjson(doc));
        documents.push({
          documentIndex: docIndex,
          sourcePath: "in-memory",
          summary,
        });
      }
      plannedCases.push({ caseId: item.caseId, outcome: item.outcome, documents });
      continue;
    }

    const resolvedPath = path.resolve(item.source);
    if (item.within) {
      await assertPathWithin(resolvedPath, item.within);
    }
    const resolved = await resolveBundleSource(resolvedPath);
    if (resolved.kind === "bundle") {
      const metaBytes = await fs.readFile(resolved.metaPath);
      if (item.sha256 && hash(metaBytes) !== item.sha256) {
        throw new Error("Replay changed after recording");
      }
      const meta = parse(
        bundleMetaSchema,
        JSON.parse(metaBytes.toString("utf8")),
        "bundle meta.json",
      );
      assertRecorderVersion(meta.recorderVersion);
      for (const [docIndex, docMeta] of meta.documents.entries()) {
        signal?.throwIfAborted();
        const eventsForSummary: RrwebEvent[] = [];
        for await (const ev of streamBundleDocumentFromMeta(resolved.dir, meta, docMeta.n)) {
          updateDeviceFromEvent(tracker, ev);
          eventsForSummary.push(ev);
        }
        const summary = summarizeDocumentTimeline(docIndex, eventsForSummary);
        const key = docStreamKey(caseIndex, item.caseId, docIndex);
        docEventOffsets.set(key, summary.eventOffsets);
        docLoaders.set(key, async () => {
          const lines: string[] = [];
          for await (const ev of streamBundleDocumentFromMeta(resolved.dir, meta, docMeta.n)) {
            lines.push(JSON.stringify(ev));
          }
          return lines.length > 0 ? `${lines.join("\n")}\n` : "";
        });
        documents.push({
          documentIndex: docIndex,
          sourcePath: item.source,
          ...(item.sha256 !== undefined ? { sourceSha256: item.sha256 } : {}),
          summary,
        });
      }
    } else {
      const recording = await readBundleAsRecording(resolved.filePath, {
        sha256: item.sha256,
        within: item.within,
      });
      assertRecorderVersion(recording.recorderVersion);
      for (const [docIndex, doc] of recording.documents.entries()) {
        for (const ev of doc.events) {
          updateDeviceFromEvent(tracker, ev);
        }
        const summary = summarizeDocumentTimeline(docIndex, doc.events);
        const key = docStreamKey(caseIndex, item.caseId, docIndex);
        docEventOffsets.set(key, summary.eventOffsets);
        docLoaders.set(key, async () => serializeDocNdjson(doc));
        documents.push({
          documentIndex: docIndex,
          sourcePath: item.source,
          ...(item.sha256 !== undefined ? { sourceSha256: item.sha256 } : {}),
          summary,
        });
      }
    }
    plannedCases.push({ caseId: item.caseId, outcome: item.outcome, documents });
  }

  const width = tracker.maxWidth > 0 ? tracker.maxWidth : 1280;
  const height = tracker.maxHeight > 0 ? tracker.maxHeight : 800;
  const dpr = tracker.maxDpr > 0 ? tracker.maxDpr : 1;
  const contextOptions: Partial<BrowserContextOptions> = {
    ...(tracker.colorScheme !== undefined ? { colorScheme: tracker.colorScheme } : {}),
    ...(tracker.reducedMotion !== undefined ? { reducedMotion: tracker.reducedMotion } : {}),
    ...(tracker.forcedColors !== undefined ? { forcedColors: tracker.forcedColors } : {}),
    ...(tracker.locale !== undefined ? { locale: tracker.locale } : {}),
    ...(tracker.timezoneId !== undefined ? { timezoneId: tracker.timezoneId } : {}),
  };

  const plan = planRunFrames(plannedCases, {
    fps,
    timing,
    ...(threshold !== undefined ? { threshold } : {}),
    ...(skipMs !== undefined ? { skipMs } : {}),
    ...(endHoldMs !== undefined ? { endHoldMs } : {}),
    ...(cardSeconds !== undefined ? { cardSeconds } : {}),
  });

  return { width, height, dpr, contextOptions, plan, docLoaders, docEventOffsets };
}

function hasEventInWindow(sortedOffsets: readonly number[], prevMs: number, nextMs: number): boolean {
  const minExclusive = prevMs + 1;
  const maxExclusive = nextMs + 1;
  if (maxExclusive <= minExclusive || sortedOffsets.length === 0) return false;
  let low = 0;
  let high = sortedOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const val = sortedOffsets[mid];
    if (val !== undefined && val < minExclusive) low = mid + 1;
    else high = mid;
  }
  const candidate = sortedOffsets[low];
  return candidate !== undefined && candidate < maxExclusive;
}

/**
 * Renders every planned frame on the single render page under the sealed network + nonce CSP
 * and invokes `onFrame` with each PNG buffer (reusing unchanged PNGs when dirty-frame checks hold).
 */
export async function renderFrameStream(
  browser: Browser,
  prepared: PreparedRenderPlan,
  onFrame: (png: Buffer, frameIndex: number) => Promise<void> | void,
  options: RenderSessionOptions = {},
): Promise<RenderSessionResult> {
  const { signal, settleTimeoutMs = DEFAULT_SETTLE_TIMEOUT_MS, installAssetRoutes } = options;
  signal?.throwIfAborted();

  const startedAt = Date.now();
  const pageDoc = await renderPageDocument({ width: prepared.width, height: prepared.height });
  const context = await browser.newContext({
    viewport: { width: prepared.width, height: prepared.height },
    deviceScaleFactor: prepared.dpr,
    serviceWorkers: "block",
    ...prepared.contextOptions,
  });

  const assetMisses: string[] = [];
  const unsettled: RenderUnsettledItem[] = [];
  let reusedFrames = 0;

  const onAbort = () => {
    void context.close().catch((err: unknown) => {
      process.stderr.write(`Render context abort close warning: ${errorMessage(err)}\n`);
    });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // Route order (Playwright matches last-registered first, falling back via route.fallback()):
    // 1. Catch-all abort + asset-miss counter (registered first -> runs last)
    await context.route("**/*", (route) => {
      assetMisses.push(route.request().url());
      return route.abort();
    });

    // 2. Extra asset routes (fall back via route.fallback() on miss).
    if (installAssetRoutes) {
      await installAssetRoutes(context);
    }

    // 3. Stream verified document events on the same origin (allowed by connect-src 'self').
    await context.route(`${RENDER_ORIGIN}/events/*`, async (route) => {
      const reqUrl = new URL(route.request().url());
      const docKey = decodeURIComponent(reqUrl.pathname.slice("/events/".length));
      const loader = prepared.docLoaders.get(docKey);
      if (!loader) {
        return route.fallback();
      }
      const ndjson = await loader();
      return route.fulfill({
        status: 200,
        contentType: "application/x-ndjson; charset=utf-8",
        body: ndjson,
      });
    });

    // 4. The single render page (registered last -> runs first).
    await context.route(RENDER_PAGE_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: { "content-security-policy": pageDoc.csp },
        body: pageDoc.html,
      }),
    );

    const page = await context.newPage();
    await page.goto(RENDER_PAGE_URL);
    await page.waitForFunction(() => Boolean(window.uiVerifyRender));

    const stageClip = { x: 0, y: 0, width: prepared.width, height: prepared.height };
    let prevPng: Buffer | null = null;
    let prevStateKind: "none" | "card" | "replay" = "none";
    let prevCardKey = "";
    let prevDocKey: string | null = null;
    let prevReplayMs: number | null = null;
    let prevOverlayKey = "";
    let prevSettled = false;
    let activeDocOffsets: number[] = [];

    for (const step of prepared.plan.steps) {
      signal?.throwIfAborted();

      if (step.kind === "case-card") {
        const cardKey = `${step.caseId}\0${step.outcome}\0${step.note ?? ""}`;
        if (prevStateKind === "card" && prevCardKey === cardKey && prevPng !== null) {
          reusedFrames++;
          await onFrame(prevPng, step.frame);
          continue;
        }
        await page.evaluate(
          async (card) => {
            const render = window.uiVerifyRender;
            if (!render) throw new Error("Render page API missing");
            render.showCard(card);
            await render.awaitPaint();
          },
          {
            caseId: step.caseId,
            outcome: step.outcome,
            ...(step.note !== undefined ? { note: step.note } : {}),
          },
        );
        const png = await page.screenshot({
          type: "png",
          scale: "device",
          animations: "allow",
          caret: "hide",
          clip: stageClip,
        });
        prevPng = png;
        prevStateKind = "card";
        prevCardKey = cardKey;
        prevOverlayKey = "";
        prevSettled = true;
        await onFrame(png, step.frame);
        continue;
      }

      const docKey = step.docKey;
      const docChanged = prevDocKey !== docKey;
      if (docChanged) {
        const loadedMeta = await page.evaluate(async (key) => {
          const render = window.uiVerifyRender;
          if (!render) throw new Error("Render page API missing");
          return render.loadDocument(key);
        }, docKey);
        if (!loadedMeta.hasSnapshot) {
          throw new Error(`Document ${docKey} missing full DOM snapshot`);
        }
        activeDocOffsets = prepared.docEventOffsets.get(docKey) ?? [];
        prevDocKey = docKey;
        prevReplayMs = null;
      }

      const overlayKey = step.skippedBadge ?? "";
      if (
        !docChanged &&
        prevStateKind === "replay" &&
        prevReplayMs !== null &&
        step.replayMs >= prevReplayMs &&
        prevPng !== null &&
        prevSettled
      ) {
        if (!hasEventInWindow(activeDocOffsets, prevReplayMs, step.replayMs)) {
          if (overlayKey === prevOverlayKey) {
            reusedFrames++;
            await onFrame(prevPng, step.frame);
            prevReplayMs = step.replayMs;
            continue;
          }
          await page.evaluate(async (badge) => {
            const render = window.uiVerifyRender;
            if (!render) throw new Error("Render page API missing");
            render.setSkipBadge(badge);
            await render.awaitPaint();
          }, step.skippedBadge ?? null);
          const png = await page.screenshot({
            type: "png",
            scale: "device",
            animations: "allow",
            caret: "hide",
            clip: stageClip,
          });
          prevPng = png;
          prevOverlayKey = overlayKey;
          prevReplayMs = step.replayMs;
          await onFrame(png, step.frame);
          continue;
        }
      }

      const result = await page.evaluate(
        async ({ offsetMs, badge, timeoutMs }) => {
          const render = window.uiVerifyRender;
          if (!render) throw new Error("Render page API missing");
          render.showCard(null);
          const seekRes = render.seek(offsetMs);
          render.setSkipBadge(badge);
          const settleRes = await render.settle(seekRes.touchedCanvases, timeoutMs);
          return { seekRes, settleRes };
        },
        {
          offsetMs: step.replayMs,
          badge: step.skippedBadge ?? null,
          timeoutMs: settleTimeoutMs,
        },
      );

      if (!result.settleRes.settled) {
        unsettled.push({
          frame: step.frame,
          reason: result.settleRes.reason ?? `settle timed out after ${settleTimeoutMs}ms`,
        });
        prevSettled = false;
      } else {
        prevSettled = true;
      }

      const png = await page.screenshot({
        type: "png",
        scale: "device",
        animations: "allow",
        caret: "hide",
        clip: stageClip,
      });
      prevPng = png;
      prevStateKind = "replay";
      prevReplayMs = step.replayMs;
      prevOverlayKey = overlayKey;
      await onFrame(png, step.frame);
    }

    return {
      frames: prepared.plan.steps.length,
      reusedFrames,
      assetMisses,
      unsettled,
      renderSeconds: (Date.now() - startedAt) / 1000,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await context.close().catch((err: unknown) => {
      if (!signal?.aborted) {
        process.stderr.write(`Render context close warning: ${errorMessage(err)}\n`);
      }
    });
  }
}

/** Convenience helper to render a single recording or bundle into in-memory PNG frames. */
export async function renderRecordingToPngs(
  browser: Browser,
  source: Recording | string,
  options: {
    caseId?: string;
    outcome?: string;
    fps?: number;
    timing?: RenderTiming;
    threshold?: number;
    skipMs?: number;
    endHoldMs?: number;
    cardSeconds?: number;
    includeCard?: boolean;
    settleTimeoutMs?: number;
    sha256?: string;
    within?: string;
    signal?: AbortSignal;
    installAssetRoutes?: (context: BrowserContext) => Promise<void>;
  } = {},
): Promise<{
  frames: Buffer[];
  prepared: PreparedRenderPlan;
  result: RenderSessionResult;
}> {
  const prepared = await prepareRenderPlan(
    [
      {
        caseId: options.caseId ?? "REPLAY",
        outcome: options.outcome ?? "recorded",
        source,
        sha256: options.sha256,
        within: options.within,
      },
    ],
    {
      fps: options.fps,
      timing: options.timing,
      threshold: options.threshold,
      skipMs: options.skipMs,
      endHoldMs: options.endHoldMs,
      cardSeconds: options.cardSeconds,
      signal: options.signal,
    },
  );
  if (options.includeCard === false) {
    prepared.plan = {
      ...prepared.plan,
      steps: prepared.plan.steps.filter((s) => s.kind === "replay"),
    };
  }
  const frames: Buffer[] = [];
  const result = await renderFrameStream(
    browser,
    prepared,
    (png) => {
      frames.push(png);
    },
    {
      settleTimeoutMs: options.settleTimeoutMs,
      signal: options.signal,
      installAssetRoutes: options.installAssetRoutes,
    },
  );
  return { frames, prepared, result };
}

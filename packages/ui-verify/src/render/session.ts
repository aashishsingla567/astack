import fs from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "@playwright/test";
import {
  bundleMetaSchema,
  caseIdFromFile,
  collectBlobTypes,
  readBundleAsRecording,
  readBundleBlobs,
  readBundleHar,
  readHarContentBuffer,
  resolveBundleSource,
  streamBundleDocumentFromMeta,
  type VerifiedBundleHar,
} from "../bundle.ts";
import { hash } from "../proc.ts";
import { rrwebAssets } from "../project.ts";
import { EventType, isMarker } from "../rrweb-events.ts";
import {
  metaViewportSchema,
  parse,
  type HarEntry,
  type HarHeader,
  type Recording,
  type ReplayDocument,
  type RrwebEvent,
  type StepUnsettledItem,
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
  BLOB_ASSETS_ORIGIN,
  DEFAULT_SETTLE_TIMEOUT_MS,
  RENDER_ORIGIN,
  RENDER_PAGE_URL,
  VIEWER_BAR_HEIGHT,
  renderPageDocument,
  type RenderCardPayload,
  type RenderDocMeta,
  type RenderSeekResult,
  type RenderSettleResult,
} from "./page.ts";

export interface RenderCaseInput {
  caseId?: string;
  outcome: string;
  source: Recording | string;
  bundleDir?: string;
  sha256?: string;
  within?: string;
}

export interface RenderUnsettledItem {
  frame: number;
  reason: string;
}

export interface VerifiedRenderBlob {
  bytes: Buffer;
  type: string;
}

export interface PreparedCaseRender {
  width: number;
  height: number;
  dpr: number;
  contextOptions: Partial<BrowserContextOptions>;
  cases: PlannedCaseInput[];
  docLoaders: Map<string, () => Promise<string>>;
  docEventOffsets: Map<string, number[]>;
  hars: VerifiedBundleHar[];
  blobs: Map<string, VerifiedRenderBlob>;
}

export interface PreparedRenderPlan extends PreparedCaseRender {
  plan: RunFramePlan;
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
  controls?: boolean;
  /** Extra asset routes, registered ahead of the catch-all abort. */
  installAssetRoutes?: (context: BrowserContext) => Promise<void>;
}

export interface RenderSession {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly responseCsp: string | null;
  readonly assetMisses: string[];
  loadDocument(docKey: string): Promise<RenderDocMeta>;
  showCard(card: RenderCardPayload | null): Promise<void>;
  setSkipBadge(badge: string | null): Promise<void>;
  seekAndSettle(
    offsetMs: number,
    options?: { badge?: string | null; settleTimeoutMs?: number },
  ): Promise<{ seekRes: RenderSeekResult; settleRes: RenderSettleResult }>;
  initViewer(docKey: string): Promise<RenderDocMeta>;
  awaitPaint(): Promise<void>;
  shoot(): Promise<Buffer>;
  close(): Promise<void>;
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

function appendRecordingDocs(options: {
  caseIndex: number;
  caseId: string;
  sourcePath: string;
  sourceSha256?: string;
  recording: Recording;
  tracker: DeviceTracker;
  docLoaders: Map<string, () => Promise<string>>;
  docEventOffsets: Map<string, number[]>;
}): PlannedCaseDocument[] {
  assertRecorderVersion(options.recording.recorderVersion);
  const documents: PlannedCaseDocument[] = [];
  for (const [docIndex, doc] of options.recording.documents.entries()) {
    for (const ev of doc.events) {
      updateDeviceFromEvent(options.tracker, ev);
    }
    const summary = summarizeDocumentTimeline(docIndex, doc.events);
    const key = docStreamKey(options.caseIndex, options.caseId, docIndex);
    options.docEventOffsets.set(key, summary.eventOffsets);
    options.docLoaders.set(key, async () => serializeDocNdjson(doc));
    documents.push({
      documentIndex: docIndex,
      sourcePath: options.sourcePath,
      ...(options.sourceSha256 !== undefined ? { sourceSha256: options.sourceSha256 } : {}),
      summary,
    });
  }
  return documents;
}

/**
 * Inspects case sources, verifies bundle/recording digests, and computes the largest
 * recorded viewport and DPR (with no artificial clamps) plus document loaders.
 */
export async function prepareCaseRender(
  cases: readonly RenderCaseInput[],
  { signal }: { signal?: AbortSignal } = {},
): Promise<PreparedCaseRender> {
  const tracker: DeviceTracker = {
    maxWidth: 0,
    maxHeight: 0,
    maxDpr: 0,
  };
  const docLoaders = new Map<string, () => Promise<string>>();
  const docEventOffsets = new Map<string, number[]>();
  const plannedCases: PlannedCaseInput[] = [];
  const hars: VerifiedBundleHar[] = [];
  const blobs = new Map<string, VerifiedRenderBlob>();
  const loadedAssetDirs = new Set<string>();

  const loadAssetsFromDir = async (dir: string, blobTypes: ReadonlyMap<string, string>) => {
    const resolvedDir = path.resolve(dir);
    if (!loadedAssetDirs.has(resolvedDir)) {
      loadedAssetDirs.add(resolvedDir);
      const har = await readBundleHar(resolvedDir);
      if (har) hars.push(har);
    }
    const verifiedBlobs = await readBundleBlobs(resolvedDir, blobTypes.keys());
    for (const [sha, bytes] of verifiedBlobs) {
      const existing = blobs.get(sha);
      const mimeType = blobTypes.get(sha) ?? existing?.type ?? "application/octet-stream";
      blobs.set(sha, { bytes, type: mimeType });
    }
  };

  for (const [caseIndex, item] of cases.entries()) {
    signal?.throwIfAborted();

    if (typeof item.source !== "string") {
      const caseId = item.caseId ?? item.source.caseId ?? "REPLAY";
      const caseBlobTypes = new Map<string, string>();
      for (const doc of item.source.documents) {
        collectBlobTypes(doc.events, caseBlobTypes);
      }
      const documents = appendRecordingDocs({
        caseIndex,
        caseId,
        sourcePath: "in-memory",
        recording: item.source,
        tracker,
        docLoaders,
        docEventOffsets,
      });
      if (item.bundleDir !== undefined) {
        await loadAssetsFromDir(item.bundleDir, caseBlobTypes);
      }
      plannedCases.push({ caseId, outcome: item.outcome, documents });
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
      const caseId = item.caseId ?? meta.case;
      assertRecorderVersion(meta.recorderVersion);
      const caseBlobTypes = new Map<string, string>();
      const documents: PlannedCaseDocument[] = [];
      for (const [docIndex, docMeta] of meta.documents.entries()) {
        signal?.throwIfAborted();
        const eventsForSummary: RrwebEvent[] = [];
        for await (const ev of streamBundleDocumentFromMeta(resolved.dir, meta, docMeta.n)) {
          updateDeviceFromEvent(tracker, ev);
          collectBlobTypes([ev], caseBlobTypes);
          eventsForSummary.push(ev);
        }
        const summary = summarizeDocumentTimeline(docIndex, eventsForSummary);
        const key = docStreamKey(caseIndex, caseId, docIndex);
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
      await loadAssetsFromDir(resolved.dir, caseBlobTypes);
      plannedCases.push({ caseId, outcome: item.outcome, documents });
    } else {
      const recording = await readBundleAsRecording(resolved.filePath, {
        sha256: item.sha256,
        within: item.within,
      });
      const caseId = item.caseId ?? caseIdFromFile(resolved.filePath);
      const caseBlobTypes = new Map<string, string>();
      for (const doc of recording.documents) {
        collectBlobTypes(doc.events, caseBlobTypes);
      }
      const documents = appendRecordingDocs({
        caseIndex,
        caseId,
        sourcePath: item.source,
        ...(item.sha256 !== undefined ? { sourceSha256: item.sha256 } : {}),
        recording,
        tracker,
        docLoaders,
        docEventOffsets,
      });
      if (item.bundleDir !== undefined) {
        await loadAssetsFromDir(item.bundleDir, caseBlobTypes);
      }
      plannedCases.push({ caseId, outcome: item.outcome, documents });
    }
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

  return {
    width,
    height,
    dpr,
    contextOptions,
    cases: plannedCases,
    docLoaders,
    docEventOffsets,
    hars,
    blobs,
  };
}

/** Formats off-route asset and unsettled-frame `NOTE` lines for CLI output. */
export function renderNotes(
  assetMisses: readonly string[],
  unsettled: readonly (RenderUnsettledItem | StepUnsettledItem)[],
  options: { reportFile?: string } = {},
): string[] {
  const notes: string[] = [];
  if (assetMisses.length > 0) {
    const suffix = options.reportFile ? ` (recorded in ${options.reportFile})` : "";
    notes.push(
      `NOTE ${assetMisses.length} off-route asset ${assetMisses.length === 1 ? "request" : "requests"} aborted${suffix}`,
    );
  }
  for (const item of unsettled.slice(0, 5)) {
    notes.push(
      "frame" in item
        ? `NOTE frame ${item.frame} unsettled: ${item.reason}`
        : `NOTE ${item.stepId} ${item.phase} unsettled: ${item.reason}`,
    );
  }
  if (unsettled.length > 5) {
    const suffix = options.reportFile ? ` in ${options.reportFile}` : "";
    notes.push(`NOTE ${unsettled.length - 5} more unsettled frames${suffix}`);
  }
  return notes;
}

/** Plans replay and case-card frames on top of `prepareCaseRender`. */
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
  const base = await prepareCaseRender(cases, { signal });
  const plan = planRunFrames(base.cases, {
    fps,
    timing,
    ...(threshold !== undefined ? { threshold } : {}),
    ...(skipMs !== undefined ? { skipMs } : {}),
    ...(endHoldMs !== undefined ? { endHoldMs } : {}),
    ...(cardSeconds !== undefined ? { cardSeconds } : {}),
  });

  return { ...base, plan };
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

export interface HarRouteRequestLike {
  url(): string;
  method(): string;
  headersArray(): Promise<Array<{ name: string; value: string }>>;
  postDataBuffer(): Buffer | null;
}

export interface HarRouteLike {
  request(): HarRouteRequestLike;
  fulfill(response: {
    status?: number;
    headers?: Record<string, string>;
    body?: Buffer | string;
  }): Promise<void>;
  fallback(): Promise<void>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "access-control-allow-origin",
]);

function countMatchingHeaders(
  recorded: readonly HarHeader[],
  actual: readonly HarHeader[],
): number {
  const actualSet = new Set(actual.map((h) => `${h.name.toLowerCase()}\0${h.value}`));
  let matches = 0;
  for (const h of recorded) {
    if (actualSet.has(`${h.name.toLowerCase()}\0${h.value}`)) matches++;
  }
  return matches;
}

async function findHarEntry(
  har: VerifiedBundleHar,
  url: string,
  method: string,
  reqHeaders: readonly HarHeader[],
  postData: Buffer | null,
): Promise<HarEntry | undefined> {
  const visited = new Set<HarEntry>();
  let currentUrl = url;
  let currentMethod = method;
  for (let hop = 0; hop < 20; hop++) {
    const candidates: HarEntry[] = [];
    for (const candidate of har.archive.log.entries) {
      if (candidate.response.status < 100) continue;
      if (candidate.request.url !== currentUrl || candidate.request.method !== currentMethod) {
        continue;
      }
      if (currentMethod === "POST" && postData && candidate.request.postData) {
        const expectedBody = await readHarContentBuffer(har.dir, candidate.request.postData);
        if (!expectedBody.equals(postData)) continue;
      }
      candidates.push(candidate);
    }
    if (candidates.length === 0) return undefined;
    let chosen = candidates[0];
    if (candidates.length > 1) {
      let bestScore = -1;
      for (const candidate of candidates) {
        const score = countMatchingHeaders(candidate.request.headers ?? [], reqHeaders);
        if (score > bestScore) {
          bestScore = score;
          chosen = candidate;
        }
      }
    }
    if (!chosen || visited.has(chosen)) return undefined;
    visited.add(chosen);

    const status = chosen.response.status;
    const location = (chosen.response.headers ?? []).find(
      (h) => h.name.toLowerCase() === "location",
    )?.value;
    if (REDIRECT_STATUSES.has(status) && location) {
      currentUrl = new URL(location, currentUrl).toString();
      if (
        ((status === 301 || status === 302) && currentMethod === "POST") ||
        (status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
      }
      continue;
    }
    return chosen;
  }
  return undefined;
}

function buildHarResponseHeaders(entry: HarEntry): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasContentType = false;
  for (const h of entry.response.headers ?? []) {
    const lower = h.name.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    if (lower === "content-type") hasContentType = true;
    if (lower === "set-cookie") {
      headers["set-cookie"] = headers["set-cookie"]
        ? `${headers["set-cookie"]}\n${h.value}`
        : h.value;
    } else {
      headers[h.name] = h.value;
    }
  }
  const mimeType = entry.response.content?.mimeType;
  if (!hasContentType && mimeType && mimeType !== "x-unknown") {
    headers["content-type"] = mimeType;
  }
  headers["access-control-allow-origin"] = "*";
  return headers;
}

/** Creates a sealed Playwright route handler serving recorded responses from a verified HAR or falling back on miss. */
export function createHarRouteHandler(har: VerifiedBundleHar): (route: HarRouteLike) => Promise<void> {
  return async (route) => {
    const request = route.request();
    const reqHeaders = await request.headersArray();
    const entry = await findHarEntry(
      har,
      request.url(),
      request.method(),
      reqHeaders,
      request.postDataBuffer(),
    );
    if (!entry) {
      await route.fallback();
      return;
    }
    const status = entry.response.status;
    const headers = buildHarResponseHeaders(entry);
    if (status === 204 || status === 304) {
      await route.fulfill({ status, headers });
      return;
    }
    const body = await readHarContentBuffer(har.dir, entry.response.content);
    await route.fulfill({ status, headers, body });
  };
}

/** Installs verified HAR routes for a case bundle onto `context`, falling back to the catch-all abort on miss. */
export async function installHarRoute(
  context: BrowserContext,
  har: VerifiedBundleHar,
): Promise<void> {
  const handler = createHarRouteHandler(har);
  await context.route("**/*", (route) => handler(route));
}

/** Serves sha256-verified captured `blobs/*` payloads on `http://uv-assets.invalid/<sha256>`. */
export async function installBlobRoute(
  context: BrowserContext,
  blobs: ReadonlyMap<string, VerifiedRenderBlob>,
): Promise<void> {
  await context.route(`${BLOB_ASSETS_ORIGIN}/*`, (route) => {
    const reqUrl = new URL(route.request().url());
    const sha = reqUrl.pathname.slice(1);
    const entry = blobs.get(sha);
    if (!entry) {
      return route.fallback();
    }
    return route.fulfill({
      status: 200,
      contentType: entry.type || "application/octet-stream",
      headers: {
        "cache-control": "public, max-age=31536000, immutable",
        "access-control-allow-origin": "*",
      },
      body: entry.bytes,
    });
  });
}

/**
 * Opens an isolated render context on the production render page with nonce CSP and sealed
 * routes, exposing one `shoot()` helper and one in-page API handle.
 */
export async function openRenderSession(
  browser: Browser,
  prepared: Pick<PreparedCaseRender, "width" | "height" | "dpr" | "contextOptions" | "docLoaders"> &
    Partial<Pick<PreparedCaseRender, "hars" | "blobs">>,
  options: RenderSessionOptions = {},
): Promise<RenderSession> {
  const {
    signal,
    settleTimeoutMs = DEFAULT_SETTLE_TIMEOUT_MS,
    controls = false,
    installAssetRoutes,
  } = options;
  signal?.throwIfAborted();

  const pageDoc = await renderPageDocument({
    width: prepared.width,
    height: prepared.height,
    controls,
  });
  const context = await browser.newContext({
    viewport: {
      width: prepared.width,
      height: prepared.height + (controls ? VIEWER_BAR_HEIGHT : 0),
    },
    deviceScaleFactor: prepared.dpr,
    serviceWorkers: "block",
    ...prepared.contextOptions,
  });

  const assetMisses: string[] = [];
  let closed = false;

  const onAbort = () => {
    closed = true;
    void context.close().catch((err: unknown) => {
      process.stderr.write(`Render context abort close warning: ${errorMessage(err)}\n`);
    });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const closeContext = async () => {
    signal?.removeEventListener("abort", onAbort);
    if (closed) return;
    closed = true;
    await context.close().catch((err: unknown) => {
      if (!signal?.aborted) {
        process.stderr.write(`Render context close warning: ${errorMessage(err)}\n`);
      }
    });
  };

  try {
    // Route order (Playwright matches last-registered first, falling back via route.fallback()):
    // 1. Catch-all abort + asset-miss counter (registered first -> runs last)
    await context.route("**/*", (route) => {
      assetMisses.push(route.request().url());
      return route.abort();
    });

    // 2. Verified HAR asset routes (fall back to catch-all on miss).
    for (const har of prepared.hars ?? []) {
      await installHarRoute(context, har);
    }

    // 3. Verified blob sidecar route (falls back to catch-all on unknown hash).
    if (prepared.blobs && prepared.blobs.size > 0) {
      await installBlobRoute(context, prepared.blobs);
    }

    // 4. Extra asset routes (fall back via route.fallback() on miss).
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
    const navResponse = await page.goto(RENDER_PAGE_URL);
    const responseCsp = (await navResponse?.headerValue("content-security-policy")) ?? null;
    await page.waitForFunction(() => Boolean(window.uiVerifyRender));

    const apiHandle = await page.evaluateHandle(() => {
      const render = window.uiVerifyRender;
      if (!render) throw new Error("Render page API missing");
      return render;
    });

    const stageClip = { x: 0, y: 0, width: prepared.width, height: prepared.height };
    // Every seek rebuilds the replay DOM, which restarts CSS animations. "disabled" shows
    // finished animations in their end state instead of their first frame.
    const shoot = () =>
      page.screenshot({
        type: "png",
        scale: "device",
        animations: "disabled",
        caret: "hide",
        clip: stageClip,
      });

    return {
      page,
      context,
      responseCsp,
      assetMisses,
      loadDocument: (docKey) => apiHandle.evaluate((render, key) => render.loadDocument(key), docKey),
      showCard: (card) =>
        apiHandle.evaluate(async (render, payload) => {
          render.showCard(payload);
          await render.awaitPaint();
        }, card),
      setSkipBadge: (badge) =>
        apiHandle.evaluate(async (render, text) => {
          render.setSkipBadge(text);
          await render.awaitPaint();
        }, badge),
      seekAndSettle: (offsetMs, seekOpts = {}) =>
        apiHandle.evaluate(
          async (render, arg) => {
            render.showCard(null);
            const seekRes = render.seek(arg.offsetMs);
            render.setSkipBadge(arg.badge);
            const settleRes = await render.settle(seekRes.touchedCanvases, arg.timeoutMs);
            return { seekRes, settleRes };
          },
          {
            offsetMs,
            badge: seekOpts.badge ?? null,
            timeoutMs: seekOpts.settleTimeoutMs ?? settleTimeoutMs,
          },
        ),
      initViewer: (docKey) => apiHandle.evaluate((render, key) => render.initViewer(key), docKey),
      awaitPaint: () => apiHandle.evaluate((render) => render.awaitPaint()),
      shoot,
      close: async () => {
        if (!closed && browser.isConnected()) {
          await apiHandle.dispose().catch((err: unknown) => {
            if (!signal?.aborted) {
              process.stderr.write(`Render handle dispose warning: ${errorMessage(err)}\n`);
            }
          });
        }
        await closeContext();
      },
    };
  } catch (err) {
    await closeContext();
    throw err;
  }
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
  const { signal, settleTimeoutMs = DEFAULT_SETTLE_TIMEOUT_MS } = options;
  signal?.throwIfAborted();

  const startedAt = Date.now();
  const session = await openRenderSession(browser, prepared, options);
  const unsettled: RenderUnsettledItem[] = [];
  let reusedFrames = 0;

  try {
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
        await session.showCard({
          caseId: step.caseId,
          outcome: step.outcome,
          ...(step.note !== undefined ? { note: step.note } : {}),
        });
        const png = await session.shoot();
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
        const loadedMeta = await session.loadDocument(docKey);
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
          await session.setSkipBadge(step.skippedBadge ?? null);
          const png = await session.shoot();
          prevPng = png;
          prevOverlayKey = overlayKey;
          prevReplayMs = step.replayMs;
          await onFrame(png, step.frame);
          continue;
        }
      }

      const result = await session.seekAndSettle(step.replayMs, {
        badge: step.skippedBadge ?? null,
        settleTimeoutMs,
      });

      if (!result.settleRes.settled) {
        unsettled.push({
          frame: step.frame,
          reason: result.settleRes.reason ?? `settle timed out after ${settleTimeoutMs}ms`,
        });
        prevSettled = false;
      } else {
        prevSettled = true;
      }

      const png = await session.shoot();
      prevPng = png;
      prevStateKind = "replay";
      prevReplayMs = step.replayMs;
      prevOverlayKey = overlayKey;
      await onFrame(png, step.frame);
    }

    return {
      frames: prepared.plan.steps.length,
      reusedFrames,
      assetMisses: session.assetMisses,
      unsettled,
      renderSeconds: (Date.now() - startedAt) / 1000,
    };
  } finally {
    await session.close();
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

import fs from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext } from "@playwright/test";
import {
  bundleDigest,
  bundleMetaSchema,
  readBundleAsRecording,
  readBundleMeta,
  readBundleRecordingFromMeta,
  resolveBundleSource,
} from "./bundle.ts";
import { writeJSON } from "./fsutil.ts";
import { VERB_CAPS_MS, hash, withCap } from "./proc.ts";
import { launchChromium, rrwebAssets } from "./project.ts";
import {
  DEFAULT_END_HOLD_MS,
  DEFAULT_FPS,
  docStreamKey,
  type PlannedReplayStep,
} from "./render/frames.ts";
import type { RenderViewerDocOption } from "./render/page.ts";
import {
  openRenderSession,
  prepareCaseRender,
  renderFrameStream,
  type PreparedCaseRender,
  type PreparedRenderPlan,
  type RenderSession,
  type RenderUnsettledItem,
} from "./render/session.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  actionPayloadSchema,
  parse,
  recordingSchema,
  replayStepPlanSchema,
  statePayloadSchema,
  type ActionPayload,
  type Recording,
  type RenderedFrameItem,
  type ReplayStep,
  type ReplayStepPlan,
  type RrwebEvent,
  type StepFrame,
  type StepUnsettledItem,
} from "./schemas.ts";
import { errorMessage } from "./util.ts";

export type { ReplayStep, ReplayStepPlan, StepFrame };

const MAX_STEPS_IMAGE_BYTES = 16_000_000;

interface StateCheckpoint {
  timestamp: number;
  text: string;
  bounded: boolean;
}

interface IndexedEvent {
  event: RrwebEvent;
  eventIndex: number;
}

interface BoundaryEvent {
  eventIndex: number;
  timestamp: number;
  payload: ActionPayload;
}

interface StateEvent {
  timestamp: number;
  text: string;
  bounded: boolean;
}

const quote = (value: unknown) => JSON.stringify(String(value ?? ""));

function validatePlannerRecording(raw: unknown): Recording {
  const assets = rrwebAssets();
  const recording = parse(recordingSchema, raw, "rrweb recording");
  if (recording.recorderVersion !== undefined && recording.recorderVersion !== assets.version) {
    throw new Error(
      "Replay version mismatch; use the matching pinned rrweb version to import this recording",
    );
  }
  return recording;
}

function actionText(payload: ActionPayload): string {
  switch (payload.kind) {
    case "navigation":
      return `Recorded page URL ${quote(payload.url)}.`;
    case "click":
      return `Clicked ${quote(payload.target)}.`;
    case "input":
      return payload.value !== undefined
        ? `Input ${quote(payload.value)} on ${quote(payload.target)}.`
        : `Input event on ${quote(payload.target)}.`;
    case "submit":
      return `Submit event on ${quote(payload.target)}.`;
    case "error":
      return `Recorded JavaScript error: ${quote(payload.message)}.`;
    case "http-error":
      return `Recorded HTTP status ${payload.status} for ${quote(payload.url)}.`;
    default: {
      const _exhaustive: never = payload;
      return _exhaustive;
    }
  }
}

function textChange(before: StateCheckpoint | null, after: StateCheckpoint | null): string {
  if (!before || !after) return "Page-text comparison unavailable: a checkpoint is missing.";
  if (before.text === after.text) return "No change between the available page-text checkpoints.";
  const a = before.text.split(" ");
  const b = after.text.split(" ");
  let start = 0;
  let end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end++;
  }
  const removed = a.slice(start, a.length - end).join(" ");
  const added = b.slice(start, b.length - end).join(" ");
  return [
    removed && `Recorded page text removed ${quote(removed)}.`,
    added && `Recorded page text added ${quote(added)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Deterministic observations, not model-generated explanations or inferred causes. */
export function planReplaySteps(
  rawRecording: unknown,
  { maxSteps = 24 }: { maxSteps?: number } = {},
): ReplayStepPlan {
  const recording = validatePlannerRecording(rawRecording);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) {
    throw new Error("maxSteps must be 1-100");
  }
  const steps: Omit<ReplayStep, "id">[] = [];
  const gaps: string[] = [];
  if (recording.truncated) gaps.push("Recording reached its capture limit.");
  if (recording.missingPages?.length) {
    gaps.push(`Missing pages: ${recording.missingPages.join(", ")}.`);
  }
  for (const [documentIndex, doc] of recording.documents.entries()) {
    const events: IndexedEvent[] = doc.events
      .map((event, eventIndex) => ({ event, eventIndex }))
      .sort((a, b) => a.event.timestamp - b.event.timestamp || a.eventIndex - b.eventIndex);
    const boundaries: BoundaryEvent[] = [];
    const states: StateEvent[] = [];
    let hasEndMarker = false;
    for (const { event, eventIndex } of events) {
      if (!isMarker(event)) continue;
      const payload = event.data.payload;
      const parsedState = statePayloadSchema.safeParse(payload);
      if (markerKind(event) === "end") {
        hasEndMarker = true;
      } else if (parsedState.success) {
        states.push({
          timestamp: event.timestamp,
          text: parsedState.data.text,
          bounded: Boolean(parsedState.data.bounded),
        });
      } else {
        const parsedAction = actionPayloadSchema.safeParse(payload);
        if (parsedAction.success) {
          boundaries.push({ eventIndex, timestamp: event.timestamp, payload: parsedAction.data });
        }
      }
    }
    const snapshot = events.find((e) => e.event.type === 2)?.event;
    const lastTimestamp = events.at(-1)?.event.timestamp;
    const documentGaps: string[] = [];
    if (!snapshot) documentGaps.push("Full DOM snapshot missing.");
    if (!hasEndMarker) {
      documentGaps.push("Final flush not observed; later events may be missing.");
    }
    if (doc.truncated || doc.storageError) {
      documentGaps.push(doc.storageError || "Document reached its capture limit.");
    }
    if (!boundaries.length) {
      documentGaps.push("No supported action/error/navigation markers recorded.");
    }
    gaps.push(...documentGaps.map((g) => `Document ${documentIndex + 1}: ${g}`));

    const checkpoint = (time: number): StateCheckpoint | null => {
      let low = 0;
      let high = states.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const midState = states[mid];
        if (midState && midState.timestamp <= time) low = mid + 1;
        else high = mid;
      }
      const entry = states[low - 1];
      return entry
        ? { timestamp: entry.timestamp, text: entry.text, bounded: entry.bounded }
        : null;
    };

    for (const [i, boundary] of boundaries.entries()) {
      const next = boundaries[i + 1];
      const prev = boundaries[i - 1];
      const beforeTime = boundary.timestamp - 1;
      const afterTime = Math.max(
        boundary.timestamp,
        next ? next.timestamp - 1 : (lastTimestamp ?? boundary.timestamp),
      );
      const limitations = [...documentGaps];
      const sharedTimestamp =
        (next !== undefined && next.timestamp <= boundary.timestamp) ||
        prev?.timestamp === boundary.timestamp;
      if (sharedTimestamp) {
        limitations.push("Markers share a timestamp; their visual effects cannot be separated.");
      }

      const buildFrame = (timestamp: number): StepFrame => {
        const available =
          Boolean(snapshot) && (!snapshot || timestamp >= snapshot.timestamp) && !sharedTimestamp;
        if (available) {
          return { timestamp, checkpoint: checkpoint(timestamp), available: true };
        }
        const reason = !snapshot
          ? "Full DOM snapshot missing."
          : timestamp < snapshot.timestamp
            ? "Requested time precedes the first DOM snapshot."
            : "Marker timing is ambiguous.";
        return { timestamp, checkpoint: checkpoint(timestamp), available: false, reason };
      };

      const before = buildFrame(beforeTime);
      const after = buildFrame(afterTime);
      if (before.checkpoint?.bounded || after.checkpoint?.bounded) {
        limitations.push("Page-text checkpoint was limited to 2,000 characters.");
      }
      steps.push({
        documentIndex,
        documentId: doc.documentId,
        pageId: doc.pageId ?? null,
        url: doc.url ?? "",
        eventIndex: boundary.eventIndex,
        timestamp: boundary.timestamp,
        action: boundary.payload,
        description: `${actionText(boundary.payload)} ${textChange(before.checkpoint, after.checkpoint)}`,
        before,
        after,
        limitations,
      });
    }
  }

  steps.sort(
    (a, b) =>
      a.timestamp - b.timestamp || a.documentIndex - b.documentIndex || a.eventIndex - b.eventIndex,
  );
  const selected: ReplayStep[] = steps
    .slice(0, maxSteps)
    .map((s, i) => ({ id: `step-${String(i + 1).padStart(3, "0")}`, ...s }));
  if (steps.length > maxSteps) {
    gaps.push(`Step limit: showing ${maxSteps} of ${steps.length} markers.`);
  }
  return {
    version: 1,
    source: recording.source ?? "manual",
    runId: recording.runId,
    caseId: recording.caseId,
    testedCommit: recording.testedCommit ?? "unknown",
    screenshotSource: "rrweb reconstruction; not original browser pixels",
    selection:
      "Navigation, click, input, submit and error markers. Before = marker minus 1ms. After = the last millisecond before the next marker in the same document, or the last retained event. Page text comes from recorded checkpoints, whose timestamps are retained separately. Temporal proximity does not establish causality.",
    limitations: [
      ...gaps,
      "Network disabled. External assets, canvas, uninstrumented frames and other uncaptured visual state may be missing.",
    ],
    totalMarkers: steps.length,
    steps: selected,
  };
}

/** Parses `--at t1,t2,...` into non-negative millisecond offsets. */
export function parseOffsetsList(raw: string): number[] {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error("--at must be a comma-separated list of non-negative numbers (in ms)");
  }
  return parts.map((part) => {
    const value = Number(part);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`--at offset must be a non-negative finite number, got "${part}"`);
    }
    return value;
  });
}

/** Parses `--dpr N` as a positive scale factor. */
export function parseDprOption(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 8) {
    throw new Error(`--dpr must be a positive number (<= 8), got "${raw}"`);
  }
  return value;
}

function defaultCaseArtifactDir(
  resolved: Awaited<ReturnType<typeof resolveBundleSource>>,
  suffix: string,
): string {
  if (resolved.kind === "bundle") {
    return path.join(resolved.dir, suffix);
  }
  const stem = path.basename(resolved.filePath).replace(/\.json(\.gz)?$/i, "");
  return path.join(path.dirname(resolved.filePath), `${stem}-${suffix}`);
}

function renderNotes(
  assetMisses: readonly string[],
  unsettled: readonly (RenderUnsettledItem | StepUnsettledItem)[],
): string[] {
  const notes: string[] = [];
  if (assetMisses.length > 0) {
    notes.push(
      `NOTE ${assetMisses.length} off-route asset ${assetMisses.length === 1 ? "request" : "requests"} aborted`,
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
    notes.push(`NOTE ${unsettled.length - 5} more unsettled frames`);
  }
  return notes;
}

async function renderStepsWithBrowser(
  renderPlan: PreparedRenderPlan,
  onFrame: (png: Buffer, frameIndex: number) => Promise<void> | void,
  options: {
    browser?: Browser;
    root?: string;
    settleTimeoutMs?: number;
    signal?: AbortSignal;
    installAssetRoutes?: (context: BrowserContext) => Promise<void>;
  },
) {
  const ownBrowser = options.browser === undefined;
  const browser = options.browser ?? (await launchChromium(options.root));
  let completed = false;
  try {
    const res = await renderFrameStream(browser, renderPlan, onFrame, {
      settleTimeoutMs: options.settleTimeoutMs,
      signal: options.signal,
      installAssetRoutes: options.installAssetRoutes,
    });
    completed = true;
    return res;
  } finally {
    if (ownBrowser) {
      await browser.close().catch((closeErr: unknown) => {
        if (completed) throw closeErr;
        process.stderr.write(`Chromium close warning: ${errorMessage(closeErr)}\n`);
      });
    }
  }
}

interface OffsetRenderResult {
  png(doc: number, offsetMs: number): Buffer | undefined;
  unsettledAt(doc: number, offsetMs: number): string | undefined;
  assetMisses: string[];
}

async function renderOffsets(
  prepared: PreparedCaseRender,
  targets: ReadonlyArray<{ doc: number; offsetMs: number }>,
  options: {
    browser?: Browser;
    root?: string;
    settleTimeoutMs?: number;
    signal?: AbortSignal;
    installAssetRoutes?: (context: BrowserContext) => Promise<void>;
  },
): Promise<OffsetRenderResult> {
  const caseId = prepared.cases[0]?.caseId;
  if (!caseId) {
    throw new Error("No case available to render");
  }
  const targetKey = (doc: number, offsetMs: number) => `${doc}:${offsetMs}`;
  const uniqueTargets = new Map<string, { doc: number; offsetMs: number }>();
  for (const target of targets) {
    const key = targetKey(target.doc, target.offsetMs);
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { doc: target.doc, offsetMs: target.offsetMs });
    }
  }
  const orderedTargets = [...uniqueTargets.values()].sort(
    (a, b) => a.doc - b.doc || a.offsetMs - b.offsetMs,
  );
  if (orderedTargets.length === 0) {
    return {
      png: () => undefined,
      unsettledAt: () => undefined,
      assetMisses: [],
    };
  }
  const steps: PlannedReplayStep[] = orderedTargets.map((target, index) => ({
    frame: index,
    kind: "replay",
    caseId,
    doc: target.doc,
    docKey: docStreamKey(0, caseId, target.doc),
    replayMs: target.offsetMs,
  }));
  const renderPlan: PreparedRenderPlan = {
    ...prepared,
    plan: {
      fps: DEFAULT_FPS,
      timing: "real",
      steps,
      mapping: [],
    },
  };
  const pngByKey = new Map<string, Buffer>();
  const sessionResult = await renderStepsWithBrowser(
    renderPlan,
    (png, frameIndex) => {
      const target = orderedTargets[frameIndex];
      if (target) {
        pngByKey.set(targetKey(target.doc, target.offsetMs), png);
      }
    },
    options,
  );
  const unsettledByKey = new Map<string, string>();
  for (const item of sessionResult.unsettled) {
    const target = orderedTargets[item.frame];
    if (target) {
      unsettledByKey.set(targetKey(target.doc, target.offsetMs), item.reason);
    }
  }
  return {
    png: (doc, offsetMs) => pngByKey.get(targetKey(doc, offsetMs)),
    unsettledAt: (doc, offsetMs) => unsettledByKey.get(targetKey(doc, offsetMs)),
    assetMisses: sessionResult.assetMisses,
  };
}

async function resolveCaseIdentity(casePath: string): Promise<{
  caseId: string;
  sourcePath: string;
  resolved: Awaited<ReturnType<typeof resolveBundleSource>>;
}> {
  const resolved = await resolveBundleSource(casePath);
  if (resolved.kind === "bundle") {
    const meta = await readBundleMeta(resolved.metaPath);
    return { caseId: meta.case, sourcePath: resolved.dir, resolved };
  }
  return {
    caseId: path.basename(resolved.filePath).replace(/\.json(\.gz)?$/i, ""),
    sourcePath: resolved.filePath,
    resolved,
  };
}

export interface RunFramesOptions {
  casePath: string;
  offsets: readonly number[];
  dpr?: number;
  doc?: number;
  outDir?: string;
  root?: string;
  settleTimeoutMs?: number;
  capMs?: number | null;
  browser?: Browser;
  installAssetRoutes?: (context: BrowserContext) => Promise<void>;
}

export interface RunFramesResult {
  exitCode: 0 | 2;
  caseId: string;
  doc: number;
  dpr: number;
  outDir: string;
  frames: RenderedFrameItem[];
  assetMisses: string[];
  unsettled: RenderUnsettledItem[];
  lines: string[];
  text: string;
}

/**
 * Renders exact replay millisecond offsets for one case through the single production
 * render page and writes PNG files to `outDir`.
 */
export async function runFrames(options: RunFramesOptions): Promise<RunFramesResult> {
  if (options.offsets.length === 0) {
    throw new Error("--at requires at least one millisecond offset");
  }
  for (const offsetMs of options.offsets) {
    if (!Number.isFinite(offsetMs) || offsetMs < 0) {
      throw new Error(`Offset must be a non-negative finite number, got ${offsetMs}`);
    }
  }
  const docIndex = options.doc ?? 0;
  if (!Number.isInteger(docIndex) || docIndex < 0) {
    throw new Error(`--doc must be a non-negative integer, got ${docIndex}`);
  }
  if (
    options.dpr !== undefined &&
    (!Number.isFinite(options.dpr) || options.dpr <= 0 || options.dpr > 8)
  ) {
    throw new Error(`--dpr must be a positive number (<= 8), got ${options.dpr}`);
  }

  const capMs = options.capMs === undefined ? VERB_CAPS_MS.frames : options.capMs;
  const { caseId, sourcePath, resolved } = await resolveCaseIdentity(options.casePath);
  const outDir = path.resolve(
    options.outDir ?? defaultCaseArtifactDir(resolved, "frames"),
  );

  return withCap(capMs, async (signal) => {
    const preparedCase = await prepareCaseRender(
      [{ caseId, outcome: "recorded", source: sourcePath }],
      { signal },
    );
    const caseEntry = preparedCase.cases[0];
    const targetDoc = caseEntry?.documents.find((d) => d.documentIndex === docIndex);
    if (!targetDoc) {
      const count = caseEntry?.documents.length ?? 0;
      throw new Error(
        `Document ${docIndex} not found in case "${caseId}" (${count} ${count === 1 ? "document" : "documents"})`,
      );
    }
    if (targetDoc.summary.snapshotTimestamp === null) {
      throw new Error(`Document ${docIndex} in case "${caseId}" missing full DOM snapshot`);
    }

    const totalMs = Math.max(0, targetDoc.summary.endTime - targetDoc.summary.startTime);
    const maxOffsetMs = totalMs + DEFAULT_END_HOLD_MS;
    for (const offsetMs of options.offsets) {
      if (offsetMs > maxOffsetMs) {
        throw new Error(
          `Offset ${offsetMs}ms is past the end of document ${docIndex} (max ${maxOffsetMs}ms)`,
        );
      }
    }

    const effectiveDpr = options.dpr ?? preparedCase.dpr;
    const rendered = await renderOffsets(
      { ...preparedCase, dpr: effectiveDpr },
      options.offsets.map((offsetMs) => ({ doc: docIndex, offsetMs })),
      {
        browser: options.browser,
        root: options.root,
        settleTimeoutMs: options.settleTimeoutMs,
        signal,
        installAssetRoutes: options.installAssetRoutes,
      },
    );

    await fs.mkdir(outDir, { recursive: true });
    const frames: RenderedFrameItem[] = [];
    const unsettled: RenderUnsettledItem[] = [];
    const writtenPaths = new Set<string>();
    for (const [index, offsetMs] of options.offsets.entries()) {
      const png = rendered.png(docIndex, offsetMs);
      if (!png) {
        throw new Error(`Missing rendered PNG for offset ${offsetMs}ms`);
      }
      const filePath = path.join(outDir, `doc${docIndex}-${offsetMs}ms.png`);
      if (!writtenPaths.has(filePath)) {
        await fs.writeFile(filePath, png, { mode: 0o600 });
        writtenPaths.add(filePath);
      }
      frames.push({
        index,
        offsetMs,
        doc: docIndex,
        path: filePath,
        sha256: hash(png),
        bytes: png.length,
      });
      const reason = rendered.unsettledAt(docIndex, offsetMs);
      if (reason !== undefined) {
        unsettled.push({ frame: index, reason });
      }
    }

    const exitCode: 0 | 2 = unsettled.length > 0 ? 2 : 0;
    const notes = renderNotes(rendered.assetMisses, unsettled);
    const lines = [
      ...frames.map((f) => `FILE ${f.path}`),
      ...notes,
      exitCode === 0
        ? `RESULT ${frames.length} ${frames.length === 1 ? "frame" : "frames"} rendered`
        : `RESULT undecidable (${unsettled.length} unsettled ${unsettled.length === 1 ? "frame" : "frames"})`,
    ];

    return {
      exitCode,
      caseId,
      doc: docIndex,
      dpr: effectiveDpr,
      outDir,
      frames,
      assetMisses: rendered.assetMisses,
      unsettled,
      lines,
      text: lines.join("\n"),
    };
  });
}

export interface RunStepsOptions {
  casePath: string;
  outDir?: string;
  maxSteps?: number;
  root?: string;
  settleTimeoutMs?: number;
  capMs?: number | null;
  browser?: Browser;
  installAssetRoutes?: (context: BrowserContext) => Promise<void>;
}

export interface RunStepsResult {
  exitCode: 0 | 2;
  outDir: string;
  stepsJson: string;
  stepsMd: string;
  steps: number;
  totalMarkers: number;
  recordingSha256: string;
  assetMisses: string[];
  unsettled: StepUnsettledItem[];
  plan: ReplayStepPlan;
  lines: string[];
  text: string;
}

interface StepShotJob {
  step: ReplayStep;
  phase: "before" | "after";
  docIndex: number;
  offsetMs: number;
}

function buildStepsMarkdown(report: ReplayStepPlan): string {
  const time = (t: number) => new Date(t).toISOString();
  const shaLine = report.recordingSha256 ? `; recording SHA-256: ${report.recordingSha256}` : "";
  const intro = [
    `Source: ${report.source}; build: ${report.testedCommit}${shaLine}.`,
    `Screenshots: ${report.screenshotSource}.`,
    report.selection,
    ...report.limitations,
  ].join("\n");

  const sections = report.steps.map((s) => {
    const phases = (
      [
        ["before", s.before],
        ["after", s.after],
      ] as const
    )
      .map(([phase, frame]) => {
        const checkpointText = frame.checkpoint ? time(frame.checkpoint.timestamp) : "unavailable";
        const body = frame.image
          ? `${frame.reason ? `Note: ${frame.reason}\n\n` : ""}![${phase} reconstructed frame](${frame.image.path})`
          : `Screenshot unavailable: ${frame.reason ?? "not rendered"}`;
        return `${phase}: ${time(frame.timestamp)}. Checkpoint: ${checkpointText}.\n\n${body}\n`;
      })
      .join("\n");
    const limitBlock = s.limitations.length > 0 ? `${s.limitations.join("\n")}\n` : "";
    return `## ${s.id}\n\n${s.description}\n\nDocument ${s.documentIndex + 1}, event ${s.eventIndex}, ${time(s.timestamp)}.\n${limitBlock}\n${phases}`;
  });

  return `# Replay step evidence\n\n${intro}\n\n${sections.join("\n")}`;
}

/**
 * Generates `steps.json`, `steps.md`, and step screenshots from a bare bundle or recording
 * using the planner and the single production render page.
 */
export async function runSteps(options: RunStepsOptions): Promise<RunStepsResult> {
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.steps : options.capMs;
  const resolved = await resolveBundleSource(options.casePath);
  const outDir = path.resolve(options.outDir ?? defaultCaseArtifactDir(resolved, "steps"));

  return withCap(capMs, async (signal) => {
    let recording: Recording;
    let recordingSha256: string;
    let sourcePath: string;
    if (resolved.kind === "bundle") {
      const metaBytes = await fs.readFile(resolved.metaPath);
      const meta = parse(
        bundleMetaSchema,
        JSON.parse(metaBytes.toString("utf8")),
        "bundle meta.json",
      );
      recording = await readBundleRecordingFromMeta(resolved.dir, meta);
      recordingSha256 = bundleDigest(metaBytes, meta);
      sourcePath = resolved.dir;
    } else {
      recording = await readBundleAsRecording(resolved.filePath);
      recordingSha256 = hash(await fs.readFile(resolved.filePath));
      sourcePath = resolved.filePath;
    }

    const report: ReplayStepPlan = {
      ...planReplaySteps(recording, { maxSteps: options.maxSteps }),
      recordingSha256,
    };

    const docStartTimes = recording.documents.map((doc) =>
      doc.events.reduce(
        (min, ev) => (ev.timestamp < min ? ev.timestamp : min),
        doc.events[0]?.timestamp ?? 0,
      ),
    );
    const jobs: StepShotJob[] = [];
    for (const step of report.steps) {
      const docStart = docStartTimes[step.documentIndex] ?? 0;
      for (const phase of ["before", "after"] as const) {
        const frame = step[phase];
        if (!frame.available) continue;
        jobs.push({
          step,
          phase,
          docIndex: step.documentIndex,
          offsetMs: Math.max(0, frame.timestamp - docStart),
        });
      }
    }

    let assetMisses: string[] = [];
    const unsettled: StepUnsettledItem[] = [];

    if (jobs.length > 0) {
      const caseId = report.caseId ?? path.basename(sourcePath);
      const preparedCase = await prepareCaseRender(
        [{ caseId, outcome: "recorded", source: sourcePath }],
        { signal },
      );
      const rendered = await renderOffsets(
        preparedCase,
        jobs.map((job) => ({ doc: job.docIndex, offsetMs: job.offsetMs })),
        {
          browser: options.browser,
          root: options.root,
          settleTimeoutMs: options.settleTimeoutMs,
          signal,
          installAssetRoutes: options.installAssetRoutes,
        },
      );
      assetMisses = rendered.assetMisses;

      await fs.mkdir(path.join(outDir, "screenshots"), { recursive: true });
      let imageBytes = 0;
      for (const job of jobs) {
        const frame = job.step[job.phase];
        const png = rendered.png(job.docIndex, job.offsetMs);
        if (!png) {
          throw new Error(`Missing rendered screenshot for ${job.step.id} ${job.phase}`);
        }
        if (imageBytes + png.length > MAX_STEPS_IMAGE_BYTES) {
          frame.available = false;
          frame.reason = "Screenshot bundle reached its 16MB limit.";
          continue;
        }
        imageBytes += png.length;
        const relative = `screenshots/${job.step.id}-${job.phase}.png`;
        await fs.writeFile(path.join(outDir, relative), png, { mode: 0o600 });
        frame.image = { path: relative, sha256: hash(png), bytes: png.length };
        frame.viewport = { width: preparedCase.width, height: preparedCase.height };
        const unsettledReason = rendered.unsettledAt(job.docIndex, job.offsetMs);
        if (unsettledReason !== undefined) {
          frame.reason = `Frame did not settle: ${unsettledReason}`;
          unsettled.push({
            stepId: job.step.id,
            phase: job.phase,
            reason: unsettledReason,
          });
        }
      }
    } else {
      await fs.mkdir(outDir, { recursive: true });
    }

    const validatedPlan = parse(replayStepPlanSchema, report, "steps.json");
    const stepsJsonPath = path.join(outDir, "steps.json");
    const stepsMdPath = path.join(outDir, "steps.md");
    await writeJSON(stepsJsonPath, validatedPlan);
    await fs.writeFile(stepsMdPath, buildStepsMarkdown(validatedPlan), { mode: 0o600 });

    const exitCode: 0 | 2 = unsettled.length > 0 ? 2 : 0;
    const notes = renderNotes(assetMisses, unsettled);
    const lines = [
      `FILE ${stepsJsonPath}`,
      `FILE ${stepsMdPath}`,
      ...notes,
      exitCode === 0
        ? `RESULT ${validatedPlan.steps.length} ${validatedPlan.steps.length === 1 ? "step" : "steps"}`
        : `RESULT undecidable (${unsettled.length} unsettled ${unsettled.length === 1 ? "frame" : "frames"})`,
    ];

    return {
      exitCode,
      outDir,
      stepsJson: stepsJsonPath,
      stepsMd: stepsMdPath,
      steps: validatedPlan.steps.length,
      totalMarkers: validatedPlan.totalMarkers,
      recordingSha256,
      assetMisses,
      unsettled,
      plan: validatedPlan,
      lines,
      text: lines.join("\n"),
    };
  });
}

export interface OpenRenderViewerOptions {
  source: Recording | string;
  caseId?: string;
  headless?: boolean;
  root?: string;
  browser?: Browser;
  signal?: AbortSignal;
}

export interface OpenedRenderViewer {
  readonly session: RenderSession;
  readonly docs: RenderViewerDocOption[];
  readonly sourcePath: string;
  waitUntilClosed(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Opens the production render page with interactive scrubber and play/pause controls
 * for a single case bundle or recording.
 */
export async function openRenderViewer(
  options: OpenRenderViewerOptions,
): Promise<OpenedRenderViewer> {
  const sourcePath =
    typeof options.source === "string" ? path.resolve(options.source) : "in-memory";
  const caseId =
    options.caseId ??
    (typeof options.source === "string"
      ? (await resolveCaseIdentity(options.source)).caseId
      : (options.source.caseId ?? "REPLAY"));

  const prepared = await prepareCaseRender(
    [{ caseId, outcome: "recorded", source: options.source }],
    { signal: options.signal },
  );
  const renderable = (prepared.cases[0]?.documents ?? []).filter(
    (d) => d.summary.snapshotTimestamp !== null,
  );
  if (renderable.length === 0) {
    throw new Error(`Case "${caseId}" has no document with a full DOM snapshot`);
  }

  const docs: RenderViewerDocOption[] = renderable.map((doc) => ({
    key: docStreamKey(0, caseId, doc.documentIndex),
    label: `Document ${doc.documentIndex + 1}`,
  }));

  const ownBrowser = options.browser === undefined;
  const browser =
    options.browser ??
    (await launchChromium(options.root, {
      headless: options.headless ?? false,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    }));

  let session: RenderSession;
  try {
    session = await openRenderSession(browser, prepared, {
      controls: true,
      signal: options.signal,
    });
    await session.initViewer(docs);
  } catch (err) {
    if (ownBrowser && browser.isConnected()) {
      await browser.close().catch((closeErr: unknown) => {
        process.stderr.write(`Chromium close warning: ${errorMessage(closeErr)}\n`);
      });
    }
    throw err;
  }

  const { promise: closedPromise, resolve: markClosed } = Promise.withResolvers<void>();
  browser.once("disconnected", () => markClosed());
  session.page.once("close", () => {
    if (session.context.pages().length === 0) markClosed();
  });
  session.context.on("page", (p) => {
    p.once("close", () => {
      if (session.context.pages().length === 0) markClosed();
    });
  });

  const close = async () => {
    await session.close();
    if (ownBrowser && browser.isConnected()) {
      await browser.close().catch((closeErr: unknown) => {
        if (!options.signal?.aborted) {
          process.stderr.write(`Chromium close warning: ${errorMessage(closeErr)}\n`);
        }
      });
    }
  };

  return {
    session,
    docs,
    sourcePath,
    waitUntilClosed: () => closedPromise,
    close,
  };
}

export interface RunOpenCaseResult {
  exitCode: 0;
  file: string;
  opened: boolean;
  lines: string[];
  text: string;
}

/** Launches headed Chromium on the render page with scrubber controls until closed or signalled. */
export async function runOpenCase(options: {
  casePath: string;
  headless?: boolean;
  root?: string;
}): Promise<RunOpenCaseResult> {
  const controller = new AbortController();
  const viewer = await openRenderViewer({
    source: options.casePath,
    headless: options.headless ?? false,
    root: options.root,
    signal: controller.signal,
  });

  const { promise: interruptedPromise, resolve: markInterrupted } = Promise.withResolvers<void>();
  const onSignal = () => markInterrupted();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const sig of signals) {
    process.on(sig, onSignal);
  }

  try {
    await Promise.race([viewer.waitUntilClosed(), interruptedPromise]);
  } finally {
    for (const sig of signals) {
      process.off(sig, onSignal);
    }
    await viewer.close();
  }

  const lines = [`FILE ${viewer.sourcePath}`, "RESULT 1 case opened"];
  return {
    exitCode: 0,
    file: viewer.sourcePath,
    opened: true,
    lines,
    text: lines.join("\n"),
  };
}

import { EventType, isUserInteraction } from "../rrweb-events.ts";
import type { ReviewFrame, ReviewMappingEntry, RrwebEvent } from "../schemas.ts";

export const DEFAULT_FPS = 30;
export const MIN_FPS = 24;
export const MAX_FPS = 60;
export const DEFAULT_END_HOLD_MS = 500;
export const DEFAULT_CARD_SECONDS = 0.6;

// rrweb's own threshold is 10s. ui-verify recordings are page loads and short waits
// (typically 1-10s) between scripted actions, so anything idle for more than 1.5s is skipped.
export const inactivePeriodThreshold = 1500;
// A skipped stretch is traversed in about this long, however long it was. rrweb alone
// would play a 3s gap at 1x because it fast-forwards by round(gap / 5s).
export const skipPlayMs = 500;

export type RenderTiming = "skip-idle" | "real";
export type Span = readonly [start: number, end: number];

export interface DocumentTimelineSummary {
  documentIndex: number;
  startTime: number;
  endTime: number;
  snapshotTimestamp: number | null;
  interactionOffsets: number[];
  eventOffsets: number[];
}

export interface PlannedDocumentFrame {
  replayMs: number;
  skippedBadge?: string;
}

export interface PlannedDocumentResult {
  replayStart: number;
  replayEnd: number;
  skippedSeconds: number;
  spans: Span[];
  frames: PlannedDocumentFrame[];
}

export interface PlannedCaseDocument {
  documentIndex: number;
  sourcePath: string;
  sourceSha256?: string;
  summary: DocumentTimelineSummary;
}

export interface PlannedCaseInput {
  caseId: string;
  outcome: string;
  documents: PlannedCaseDocument[];
}

export interface PlannedCardStep {
  frame: number;
  kind: "case-card";
  caseId: string;
  outcome: string;
  note?: string;
}

export interface PlannedReplayStep {
  frame: number;
  kind: "replay";
  caseId: string;
  doc: number;
  replayMs: number;
  skippedBadge?: string;
}

export type PlannedVideoStep = PlannedCardStep | PlannedReplayStep;

export interface RunFramePlan {
  fps: number;
  timing: RenderTiming;
  steps: PlannedVideoStep[];
  reviewFrames: ReviewFrame[];
  mapping: ReviewMappingEntry[];
}

/** Formats an idle span duration as "+Ns skipped" (using tenths only when non-integer). */
export function formatSkippedBadge(spanMs: number): string {
  const tenths = Math.round(spanMs / 100);
  return `+${tenths / 10}s skipped`;
}

/** Summarizes a document's event timestamps and interaction offsets without retaining payloads. */
export function summarizeDocumentTimeline(
  documentIndex: number,
  events: Iterable<RrwebEvent>,
): DocumentTimelineSummary {
  let startTime: number | undefined;
  let endTime: number | undefined;
  let snapshotTimestamp: number | null = null;
  const rawInteractions: number[] = [];
  const rawTimestamps: number[] = [];

  for (const event of events) {
    rawTimestamps.push(event.timestamp);
    if (startTime === undefined || event.timestamp < startTime) startTime = event.timestamp;
    if (endTime === undefined || event.timestamp > endTime) endTime = event.timestamp;
    if (event.type === EventType.FullSnapshot && snapshotTimestamp === null) {
      snapshotTimestamp = event.timestamp;
    }
    if (isUserInteraction(event)) {
      rawInteractions.push(event.timestamp);
    }
  }

  const base = startTime ?? 0;
  const interactionOffsets = rawInteractions.map((ts) => ts - base).sort((a, b) => a - b);
  const eventOffsets = rawTimestamps.map((ts) => ts - base).sort((a, b) => a - b);
  return {
    documentIndex,
    startTime: base,
    endTime: endTime ?? base,
    snapshotTimestamp,
    interactionOffsets,
    eventOffsets,
  };
}

/**
 * Idle stretches as [start, end] offsets in ms from `from`, ending at the next user interaction.
 * Like rrweb, the stretch after the last interaction is not skipped.
 */
export function inactiveSpansFromOffsets(
  interactionOffsets: readonly number[],
  { from = 0, threshold = inactivePeriodThreshold } = {},
): Span[] {
  const times = [from, ...interactionOffsets.filter((t) => t >= from).sort((a, b) => a - b)];
  const spans: Span[] = [];
  let previous = from;
  for (const time of times.slice(1)) {
    if (time - previous > threshold) spans.push([previous, time]);
    previous = time;
  }
  return spans;
}

/**
 * Idle stretches as [start, end] offsets in ms from `from`, ending at the next user interaction.
 * Like rrweb, the stretch after the last interaction is not skipped.
 */
export function inactiveSpans(
  events: RrwebEvent[],
  { from = 0, threshold = inactivePeriodThreshold } = {},
): Span[] {
  if (events.length === 0) return [];
  const start = Math.min(...events.map((e) => e.timestamp));
  const interactions = events.filter(isUserInteraction).map((e) => e.timestamp - start);
  return inactiveSpansFromOffsets(interactions, { from, threshold });
}

/**
 * Computes the monotone replay frame plan for a single document from `from` to `to`.
 * Active stretches step at `1000 / fps`; idle spans over `threshold` are sampled over `skipMs`.
 */
export function planOffsets(
  interactionOffsets: readonly number[],
  {
    from = 0,
    to,
    fps = DEFAULT_FPS,
    timing = "skip-idle",
    threshold = inactivePeriodThreshold,
    skipMs = skipPlayMs,
  }: {
    from?: number;
    to: number;
    fps?: number;
    timing?: RenderTiming;
    threshold?: number;
    skipMs?: number;
  },
): { spans: Span[]; frames: PlannedDocumentFrame[] } {
  if (!Number.isInteger(fps) || fps < 1) {
    throw new Error(`fps must be a positive integer, got ${fps}`);
  }
  const effectiveTo = Math.max(from, to);
  if (timing === "real" || !Number.isFinite(threshold)) {
    const endRounded = Math.round(effectiveTo);
    const frames: PlannedDocumentFrame[] = [];
    for (let k = 0; ; k++) {
      const raw = from + (k * 1000) / fps;
      const rounded = Math.min(endRounded, Math.round(raw));
      const last = frames.at(-1)?.replayMs;
      if (last === undefined || rounded > last) {
        frames.push({ replayMs: rounded });
      }
      if (raw >= effectiveTo) break;
    }
    return { spans: [], frames };
  }

  const spans = inactiveSpansFromOffsets(interactionOffsets, { from, threshold });
  const step = 1000 / fps;
  const frames: PlannedDocumentFrame[] = [{ replayMs: Math.round(from) }];
  let at = from;
  while (at < effectiveTo) {
    const lastRounded = frames.at(-1)?.replayMs ?? Math.round(from);
    const activeSpan = spans.find(([a, b]) => at >= a && at < b);
    if (activeSpan) {
      const next = Math.min(
        activeSpan[1],
        at + (step * (activeSpan[1] - activeSpan[0])) / skipMs,
      );
      const rounded = Math.round(next);
      if (rounded <= lastRounded && next < effectiveTo) {
        at = activeSpan[1];
        continue;
      }
      if (rounded > lastRounded) {
        frames.push({
          replayMs: rounded,
          skippedBadge: formatSkippedBadge(activeSpan[1] - activeSpan[0]),
        });
      }
      at = next;
    } else {
      const nextSpan = spans.find(([a]) => a > at);
      const clampTo = nextSpan ? Math.min(effectiveTo, nextSpan[0]) : effectiveTo;
      const next = Math.min(clampTo, at + step);
      const rounded = Math.round(next);
      if (nextSpan && next === nextSpan[0] && rounded <= lastRounded) {
        at = nextSpan[0];
        continue;
      }
      if (rounded > lastRounded) {
        frames.push({ replayMs: rounded });
      }
      at = next;
    }
  }
  return { spans, frames };
}

/**
 * Replay offsets (ms) to render, one per output frame. Active time advances at 1x; each
 * idle stretch is sampled evenly over `skipPlayMs` of output so loading states stay visible.
 */
export function frameOffsets(
  events: RrwebEvent[],
  {
    from = 0,
    to,
    fps = DEFAULT_FPS,
    threshold = inactivePeriodThreshold,
    skipMs = skipPlayMs,
    timing = "skip-idle",
  }: {
    from?: number;
    to: number;
    fps?: number;
    threshold?: number;
    skipMs?: number;
    timing?: RenderTiming;
  },
): number[] {
  if (events.length === 0) return [Math.round(from)];
  const start = Math.min(...events.map((e) => e.timestamp));
  const interactions = events.filter(isUserInteraction).map((e) => e.timestamp - start);
  return planOffsets(interactions, { from, to, fps, timing, threshold, skipMs }).frames.map(
    (f) => f.replayMs,
  );
}

/** Plans a single document's frames from its summary, ending at last event + `endHoldMs`. */
export function planDocumentFrames(
  summary: DocumentTimelineSummary,
  {
    fps = DEFAULT_FPS,
    timing = "skip-idle",
    threshold = inactivePeriodThreshold,
    skipMs = skipPlayMs,
    endHoldMs = DEFAULT_END_HOLD_MS,
  }: {
    fps?: number;
    timing?: RenderTiming;
    threshold?: number;
    skipMs?: number;
    endHoldMs?: number;
  } = {},
): PlannedDocumentResult {
  const total = Math.max(0, summary.endTime - summary.startTime);
  const from =
    summary.snapshotTimestamp !== null
      ? Math.min(total, Math.max(0, summary.snapshotTimestamp - summary.startTime))
      : 0;
  const to = total + Math.max(0, endHoldMs);
  const { spans, frames } = planOffsets(summary.interactionOffsets, {
    from,
    to,
    fps,
    timing,
    threshold,
    skipMs,
  });
  const skippedMs = spans.reduce((sum, [a, b]) => sum + (b - a), 0);
  return {
    replayStart: from / 1000,
    replayEnd: to / 1000,
    skippedSeconds: skippedMs / 1000,
    spans,
    frames,
  };
}

/** Plans the complete sequence of case-card and replay frames for a run. */
export function planRunFrames(
  cases: readonly PlannedCaseInput[],
  {
    fps = DEFAULT_FPS,
    timing = "skip-idle",
    threshold = inactivePeriodThreshold,
    skipMs = skipPlayMs,
    endHoldMs = DEFAULT_END_HOLD_MS,
    cardSeconds = DEFAULT_CARD_SECONDS,
  }: {
    fps?: number;
    timing?: RenderTiming;
    threshold?: number;
    skipMs?: number;
    endHoldMs?: number;
    cardSeconds?: number;
  } = {},
): RunFramePlan {
  const steps: PlannedVideoStep[] = [];
  const reviewFrames: ReviewFrame[] = [];
  const mapping: ReviewMappingEntry[] = [];
  const cardFrameCount = Math.max(1, Math.round(cardSeconds * fps));
  let frameIndex = 0;

  for (const item of cases) {
    const renderableDocs = item.documents.filter((d) => d.summary.snapshotTimestamp !== null);
    const cardStartFrame = frameIndex;
    const note = renderableDocs.length > 0 ? undefined : "NO RECORDING";
    for (let i = 0; i < cardFrameCount; i++) {
      steps.push({
        frame: frameIndex,
        kind: "case-card",
        caseId: item.caseId,
        outcome: item.outcome,
        ...(note !== undefined ? { note } : {}),
      });
      reviewFrames.push({
        frame: frameIndex,
        kind: "case-card",
        caseId: item.caseId,
      });
      frameIndex++;
    }
    mapping.push({
      kind: "case-card",
      caseId: item.caseId,
      reviewStart: cardStartFrame / fps,
      reviewEnd: frameIndex / fps,
    });

    for (const doc of renderableDocs) {
      const planned = planDocumentFrames(doc.summary, {
        fps,
        timing,
        threshold,
        skipMs,
        endHoldMs,
      });
      const docStartFrame = frameIndex;
      for (const frame of planned.frames) {
        steps.push({
          frame: frameIndex,
          kind: "replay",
          caseId: item.caseId,
          doc: doc.documentIndex,
          replayMs: frame.replayMs,
          ...(frame.skippedBadge !== undefined ? { skippedBadge: frame.skippedBadge } : {}),
        });
        reviewFrames.push({
          frame: frameIndex,
          kind: "replay",
          caseId: item.caseId,
          doc: doc.documentIndex,
          replayMs: frame.replayMs,
          ...(frame.skippedBadge !== undefined ? { skippedBadge: frame.skippedBadge } : {}),
        });
        frameIndex++;
      }
      mapping.push({
        kind: "replay-render",
        caseId: item.caseId,
        source: doc.sourcePath,
        ...(doc.sourceSha256 !== undefined ? { sourceSha256: doc.sourceSha256 } : {}),
        documentIndex: doc.documentIndex,
        replayStart: planned.replayStart,
        replayEnd: planned.replayEnd,
        skippedSeconds: planned.skippedSeconds,
        frames: planned.frames.length,
        reviewStart: docStartFrame / fps,
        reviewEnd: frameIndex / fps,
      });
    }
  }

  return { fps, timing, steps, reviewFrames, mapping };
}

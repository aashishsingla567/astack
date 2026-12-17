import { validateRecording } from "./replay.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  actionPayloadSchema,
  statePayloadSchema,
  type ActionPayload,
  type Recording,
  type ReplayStep,
  type ReplayStepPlan,
  type RrwebEvent,
  type StepFrame,
} from "./schemas.ts";

export type { ReplayStep, ReplayStepPlan, StepFrame };

interface StateCheckpoint {
  timestamp: number;
  text: string;
  bounded: boolean;
}

const quote = (value: unknown) => JSON.stringify(String(value ?? ""));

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

/** Deterministic observations, not model-generated explanations or inferred causes. */
export function planReplaySteps(
  rawRecording: unknown,
  { maxSteps = 24 }: { maxSteps?: number } = {},
): ReplayStepPlan {
  const recording: Recording = validateRecording(rawRecording);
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

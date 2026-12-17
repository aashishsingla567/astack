import { rrwebAssets } from "./project.ts";
import { isMarker, markerKind } from "./rrweb-events.ts";
import {
  parse,
  recordingSchema,
  type Recording,
} from "./schemas.ts";

/** Validates untrusted JSON into a typed rrweb Recording (no document or event caps). */
export function validateRecording(raw: unknown): Recording {
  const assets = rrwebAssets();
  const recording = parse(recordingSchema, raw, "rrweb recording");
  if (recording.recorderVersion !== undefined && recording.recorderVersion !== assets.version) {
    throw new Error(
      "Replay version mismatch; use the matching pinned rrweb version to import this recording",
    );
  }
  return recording;
}

/** Builds a bounded 32KB text timeline of observed semantic checkpoints and gaps. */
export function readableTimeline(
  recording: Recording,
  {
    requirement,
    expected,
    outcome,
  }: { requirement?: string; expected?: string; outcome?: string } = {},
): string {
  const lines = [
    `Replay ${recording.runId || "manual"} / ${recording.caseId || "manual"}`,
    `Source: ${recording.source}; build: ${recording.testedCommit || "unknown"}; rrweb: ${recording.recorderVersion || "unknown"}`,
    ...(recording.testedIdentity?.dirty
      ? [`Local candidate; working diff: ${recording.testedIdentity.diffHash}`]
      : []),
    ...(requirement
      ? [`Requirement: ${requirement}`, `Expected: ${expected}`, `Outcome: ${outcome}`]
      : []),
    "Observed evidence follows. Missing data is unknown; a replay does not establish the code-level cause.",
  ];
  const events = recording.documents.flatMap((doc, index) =>
    doc.events.flatMap((event) =>
      isMarker(event) ? [{ doc, index, event, payload: event.data.payload }] : [],
    ),
  );
  events.sort((a, b) => a.event.timestamp - b.event.timestamp);
  const firstStamps = recording.documents.flatMap((d) =>
    d.events.slice(0, 1).map((e) => e.timestamp),
  );
  const start = firstStamps.length ? Math.min(...firstStamps) : 0;
  let used = lines.join("\n").length;
  let limited = false;
  for (const { doc, index, event, payload } of events) {
    const line = `${((event.timestamp - start) / 1000).toFixed(3)}s [${doc.pageId || `document-${index + 1}`}] ${JSON.stringify(payload)}`;
    if (used + line.length > 32_000) {
      limited = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (limited) lines.push("[Timeline limited to 32KB; inspect raw replay for remaining events.]");
  for (const [index, doc] of recording.documents.entries()) {
    if (!doc.events.some((e) => e.type === 2))
      lines.push(`[document-${index + 1}: missing full DOM snapshot]`);
    if (!doc.events.some((e) => markerKind(e) === "end"))
      lines.push(`[document-${index + 1}: final flush not observed; end may be missing]`);
    if (doc.truncated || doc.storageError)
      lines.push(`[document-${index + 1}: ${doc.storageError || "capture limit reached"}]`);
  }
  if (recording.truncated || recording.missingPages?.length) {
    lines.push(
      `[Partial recording: ${recording.truncated ? "capture limit reached; " : ""}missing pages: ${(recording.missingPages || []).join(", ")}]`,
    );
  }
  if (recording.captureErrors?.length) {
    lines.push(`[Capture errors: ${recording.captureErrors.join("; ")}]`);
  }
  return lines.join("\n") + "\n";
}

import { array, literal, number, object, string, type Infer } from "automation-core/schema";
import type { Marker } from "./markers.ts";
import type { Cue, Pacing } from "./script.ts";

/** timeline.json: the edit decision list in output time. Verify reads it back. */
export const timelineSchema = object({
  version: literal(1),
  slug: string,
  voice: literal("silent", "command", "files"),
  canvas: object({ width: number, height: number, fps: number }),
  durationMs: number,
  segments: array(
    object({
      cueId: string,
      text: string,
      sourceInMs: number,
      sourceOutMs: number,
      holdMs: number,
      outStartMs: number,
      voiceMs: number,
      outEndMs: number,
    }),
  ),
  audio: array(object({ cueId: string, offsetMs: number, durationMs: number })),
  chapters: array(object({ title: string, startMs: number, endMs: number })),
  presses: array(object({ label: string, tMs: number })),
});
export type Timeline = Infer<typeof timelineSchema>;
export type Segment = Timeline["segments"][number];
export type Edl = Pick<Timeline, "durationMs" | "segments" | "audio" | "chapters" | "presses">;

export interface EdlInput {
  cues: Cue[];
  markers: Marker[];
  pacing: Pacing;
  /** Voice duration per cue ID, from the voice provider. */
  voices: Map<string, { durationMs: number }>;
  audio: boolean;
  /** Output frame rate. Segment boundaries and cue lengths fall on whole frames. */
  fps: number;
}

/**
 * Maps each cue's step range to output time. A cue lasts for the longest of its source range
 * (plus holdMs), its lead, voice and tail, and minCueMs, rounded up to whole frames; the last frame
 * is held for the rest.
 */
export function buildEdl({ cues, markers, pacing, voices, audio, fps }: EdlInput): Edl {
  const snap = (ms: number) => (Math.round((ms * fps) / 1000) * 1000) / fps;
  // Rounds up, so a cue is never shorter than its voice. The tolerance stops float noise on a
  // length already on the grid from adding a frame.
  const snapUp = (ms: number) => (Math.ceil((ms * fps) / 1000 - 1e-6) * 1000) / fps;
  const segments: Segment[] = [];
  let outStart = 0;
  for (const cue of cues) {
    const begin = markers.find((m) => m.kind === "step-begin" && m.id === cue.step);
    const end = markers.findLast((m) => m.kind === "step-end" && m.id === cue.step);
    if (begin === undefined || end === undefined) {
      throw new Error(`Cue "${cue.id}" needs step "${cue.step}", which markers.json does not record`);
    }
    const voice = voices.get(cue.id);
    if (voice === undefined) throw new Error(`Cue "${cue.id}" has no voice`);
    if (end.tMs < begin.tMs) throw new Error(`Step "${cue.step}" ends before it begins`);
    const sourceInMs = snap(begin.tMs);
    // A step shorter than one frame still keeps one source frame, so the hold has a frame to clone.
    const sourceOutMs = Math.max(snap(end.tMs), sourceInMs + 1000 / fps);
    const sourceMs = sourceOutMs - sourceInMs;
    const length = snapUp(
      Math.max(
        sourceMs + (cue.holdMs ?? 0),
        pacing.leadMs + voice.durationMs + pacing.tailMs,
        pacing.minCueMs,
      ),
    );
    segments.push({
      cueId: cue.id,
      text: cue.caption ?? cue.say,
      sourceInMs,
      sourceOutMs,
      holdMs: length - sourceMs,
      outStartMs: outStart,
      voiceMs: voice.durationMs,
      outEndMs: outStart + length,
    });
    outStart += length;
  }

  // Chapter and press markers map to the nearest cue range when they fall between cues.
  const mapTime = (t: number): number => {
    const gap = (s: Segment) =>
      t < s.sourceInMs ? s.sourceInMs - t : t > s.sourceOutMs ? t - s.sourceOutMs : 0;
    const near = segments.reduce((best, s) => (gap(s) < gap(best) ? s : best));
    const within = Math.min(Math.max(t - near.sourceInMs, 0), near.sourceOutMs - near.sourceInMs);
    return snap(near.outStartMs + within);
  };
  const starts = markers
    .filter((m) => m.kind === "chapter")
    .map((m) => ({ title: m.label ?? "", startMs: mapTime(m.tMs) }))
    .sort((a, b) => a.startMs - b.startMs);
  const chapters = starts.map((c, i) => ({ ...c, endMs: starts[i + 1]?.startMs ?? outStart }));
  const presses = markers
    .filter((m) => m.kind === "press")
    .map((m) => ({ label: m.label ?? "", tMs: mapTime(m.tMs) }));
  const audioEntries = audio
    ? segments.map((s) => ({
        cueId: s.cueId,
        offsetMs: s.outStartMs + pacing.leadMs,
        durationMs: s.voiceMs,
      }))
    : [];
  return { durationMs: outStart, segments, audio: audioEntries, chapters, presses };
}

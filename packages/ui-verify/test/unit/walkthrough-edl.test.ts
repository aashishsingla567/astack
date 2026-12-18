import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildEdl } from "../../src/walkthrough/edl.ts";
import type { Marker } from "../../src/walkthrough/markers.ts";
import { DEFAULT_PACING, type Cue } from "../../src/walkthrough/script.ts";

const cue = (id: string, extra: { step?: string; holdMs?: number } = {}): Cue => ({
  id,
  step: extra.step ?? id,
  say: "Say it.",
  holdMs: extra.holdMs,
});
const steps = (id: string, begin: number, end: number): Marker[] => [
  { kind: "step-begin", id, tMs: begin },
  { kind: "step-end", id, tMs: end },
];
const voices = (entries: Record<string, number>) =>
  new Map(Object.entries(entries).map(([id, durationMs]) => [id, { durationMs }] as const));

test("EDL holds the last frame until lead, voice and tail fit", () => {
  const edl = buildEdl({
    cues: [cue("a")],
    markers: steps("a", 0, 1000),
    pacing: DEFAULT_PACING,
    voices: voices({ a: 2000 }),
    audio: true,
  });
  const segment = edl.segments[0];
  assert.ok(segment);
  assert.equal(segment.outEndMs - segment.outStartMs, 2800);
  assert.equal(segment.holdMs, 1800);
  assert.equal(edl.audio[0]?.offsetMs, 400);
  assert.equal(edl.durationMs, 2800);
});

test("EDL applies minCueMs and the cue holdMs", () => {
  const edl = buildEdl({
    cues: [cue("a", { holdMs: 500 })],
    markers: steps("a", 0, 100),
    pacing: DEFAULT_PACING,
    voices: voices({ a: 0 }),
    audio: false,
  });
  assert.equal(edl.durationMs, 1500);
  assert.equal(edl.segments[0]?.holdMs, 1400);
  assert.deepEqual(edl.audio, []);
});

test("EDL names the cue whose step is missing from the markers", () => {
  assert.throws(
    () =>
      buildEdl({
        cues: [cue("a", { step: "gone" })],
        markers: steps("a", 0, 100),
        pacing: DEFAULT_PACING,
        voices: voices({ a: 0 }),
        audio: false,
      }),
    /Cue "a" needs step "gone"/,
  );
});

test("EDL maps chapter markers into output time", () => {
  const edl = buildEdl({
    cues: [cue("a"), cue("b")],
    markers: [
      ...steps("a", 0, 1000),
      ...steps("b", 2000, 3000),
      { kind: "chapter", label: "Second", tMs: 2500 },
    ],
    pacing: DEFAULT_PACING,
    voices: voices({ a: 0, b: 0 }),
    audio: false,
  });
  assert.equal(edl.durationMs, 3000);
  assert.deepEqual(edl.chapters, [{ title: "Second", startMs: 2000, endMs: 3000 }]);
});

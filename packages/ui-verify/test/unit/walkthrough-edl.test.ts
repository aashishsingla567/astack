import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildEdl } from "../../src/walkthrough/edl.ts";
import type { Marker } from "../../src/walkthrough/markers.ts";
import { DEFAULT_PACING, type Cue } from "../../src/walkthrough/script.ts";
import { buildSrt, captionsFrom } from "../../src/walkthrough/srt.ts";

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
    fps: 30,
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
    fps: 30,
  });
  assert.equal(edl.durationMs, 1500);
  assert.equal(edl.segments[0]?.holdMs, 1400);
  assert.deepEqual(edl.audio, []);
});

test("EDL keeps one source frame for a step shorter than a frame", () => {
  const edl = buildEdl({
    cues: [cue("a")],
    markers: steps("a", 1500, 1505),
    pacing: DEFAULT_PACING,
    voices: voices({ a: 0 }),
    audio: false,
    fps: 30,
  });
  const segment = edl.segments[0];
  assert.ok(segment);
  const frame = (ms: number) => Math.round((ms * 30) / 1000);
  assert.equal(frame(segment.sourceInMs), 45);
  assert.equal(frame(segment.sourceOutMs), 46);
  assert.equal(frame(segment.outEndMs - segment.outStartMs), frame(segment.sourceOutMs - segment.sourceInMs + segment.holdMs));
});

test("EDL rounds a narration-led cue up so its captions never overlap", () => {
  const edl = buildEdl({
    cues: [cue("a"), cue("b")],
    markers: [...steps("a", 0, 100), ...steps("b", 100, 200)],
    pacing: { ...DEFAULT_PACING, leadMs: 0, tailMs: 0, minCueMs: 0 },
    voices: voices({ a: 438, b: 438 }),
    audio: true,
    fps: 30,
  });
  for (const segment of edl.segments) {
    assert.ok(segment.outEndMs - segment.outStartMs >= segment.voiceMs, `${segment.cueId} is shorter than its voice`);
  }
  assert.doesNotThrow(() => buildSrt(captionsFrom(edl.segments, 0)));
});

test("EDL does not add a frame to a length already on the grid", () => {
  const edl = buildEdl({
    cues: [cue("a")],
    markers: steps("a", 1500, 2333),
    pacing: { ...DEFAULT_PACING, leadMs: 0, tailMs: 0, minCueMs: 0 },
    voices: voices({ a: 0 }),
    audio: false,
    fps: 30,
  });
  const segment = edl.segments[0];
  assert.ok(segment);
  assert.equal(Math.round(((segment.outEndMs - segment.outStartMs) * 30) / 1000), 25);
  assert.ok(Math.abs(segment.holdMs) < 1e-9, `holdMs is ${segment.holdMs}`);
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
        fps: 30,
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
    fps: 30,
  });
  assert.equal(edl.durationMs, 3000);
  assert.deepEqual(edl.chapters, [{ title: "Second", startMs: 2000, endMs: 3000 }]);
});

test("EDL puts segment boundaries and cue lengths on the frame grid", () => {
  const fps = 30;
  const edl = buildEdl({
    cues: [cue("a"), cue("b")],
    markers: [...steps("a", 0, 1010), ...steps("b", 1500, 2333)],
    pacing: DEFAULT_PACING,
    voices: voices({ a: 1234, b: 500 }),
    audio: true,
    fps,
  });
  // A time is on the grid when it is a whole number of frames, where a frame is 1000 / fps ms.
  const onGrid = (ms: number) => Math.abs((ms * fps) / 1000 - Math.round((ms * fps) / 1000)) < 1e-9;
  assert.equal(edl.segments.length, 2);
  assert.equal(edl.segments[0]?.sourceOutMs, 1000);
  for (const segment of edl.segments) {
    for (const ms of [segment.sourceInMs, segment.sourceOutMs, segment.outStartMs, segment.outEndMs]) {
      assert.ok(onGrid(ms), `${ms} ms is off the frame grid`);
    }
    assert.ok(onGrid(segment.outEndMs - segment.outStartMs), `${segment.cueId} length is off the grid`);
  }
});

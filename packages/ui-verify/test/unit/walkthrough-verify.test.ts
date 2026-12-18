import { test } from "bun:test";
import assert from "node:assert/strict";
import type { Marker } from "../../src/walkthrough/markers.ts";
import type { ProbeStream } from "../../src/walkthrough/probe.ts";
import type { Cue } from "../../src/walkthrough/script.ts";
import {
  MAX_BYTES,
  avIssue,
  captionIssue,
  codecIssue,
  durationIssue,
  errorIssue,
  loudnessIssue,
  parseLoudness,
  parseSilences,
  silenceIssue,
  sizeIssue,
  srtIssue,
  stepsIssue,
} from "../../src/walkthrough/verify.ts";

const canvas = { width: 1280, height: 720, fps: 30 };
const video: ProbeStream = {
  codec_type: "video",
  codec_name: "h264",
  pix_fmt: "yuv420p",
  width: 1280,
  height: 720,
  avg_frame_rate: "30/1",
};

test("codec check fails on the wrong codec and passes on the EDL canvas", () => {
  assert.equal(codecIssue([video], canvas, false), null);
  assert.match(codecIssue([{ ...video, codec_name: "vp9" }], canvas, false) ?? "", /expected h264/);
  assert.match(codecIssue([video], canvas, true) ?? "", /audio is missing/);
});

test("duration check fails when the file is more than one frame off the EDL", () => {
  assert.equal(durationIssue(1010, 1000, 33.3), null);
  assert.match(durationIssue(1066, 1000, 33.3) ?? "", /EDL/);
});

test("A/V check fails when audio and video differ by more than one frame", () => {
  assert.equal(avIssue(1000, 1020, 33.3), null);
  assert.match(avIssue(1000, 1100, 33.3) ?? "", /audio 1100 ms/);
});

test("size check fails over the budget", () => {
  assert.equal(sizeIssue(MAX_BYTES, MAX_BYTES), null);
  assert.match(sizeIssue(MAX_BYTES + 1, MAX_BYTES) ?? "", /budget/);
});

test("SRT check fails on non-monotonic timing and on text that differs from the script", () => {
  const first = { startMs: 0, endMs: 1000, lines: ["a"] };
  assert.equal(srtIssue([first, { startMs: 1000, endMs: 2000, lines: ["b"] }], ["a", "b"]), null);
  assert.match(
    srtIssue([first, { startMs: 500, endMs: 900, lines: ["b"] }], ["a", "b"]) ?? "",
    /not monotonic/,
  );
  assert.match(srtIssue([first, { startMs: 1000, endMs: 2000, lines: ["c"] }], ["a", "b"]) ?? "", /differs/);
});

test("caption check fails on a line longer than 42 characters", () => {
  assert.equal(captionIssue([{ startMs: 0, endMs: 1, lines: ["x".repeat(42)] }]), null);
  assert.match(captionIssue([{ startMs: 0, endMs: 1, lines: ["x".repeat(43)] }]) ?? "", /43/);
});

test("steps check fails when a cue's step has no end marker", () => {
  const cues: Cue[] = [{ id: "a", step: "a", say: "Hi." }];
  const complete: Marker[] = [
    { kind: "step-begin", id: "a", tMs: 0 },
    { kind: "step-end", id: "a", tMs: 10 },
  ];
  assert.equal(stepsIssue(complete, cues), null);
  assert.match(stepsIssue(complete.slice(0, 1), cues) ?? "", /cue a/);
});

test("error check fails when a page or console error was recorded", () => {
  assert.equal(errorIssue([{ kind: "title", tMs: 0 }]), null);
  assert.match(errorIssue([{ kind: "error", label: "boom", tMs: 0 }]) ?? "", /1 page or console/);
});

test("loudness check fails outside -16 LUFS ±0.5 or above -1 dBFS true peak", () => {
  assert.equal(loudnessIssue(-16.2, -1.5), null);
  assert.match(loudnessIssue(-20, -1.5) ?? "", /LUFS/);
  assert.match(loudnessIssue(-16, -0.5) ?? "", /true peak/);
});

test("ebur128 and silencedetect output parse into checkable values", () => {
  const loudness = parseLoudness(
    "Summary:\n\n  Integrated loudness:\n    I:         -16.1 LUFS\n    Threshold: -26.1 LUFS\n\n  True peak:\n    Peak:       -1.4 dBFS\n",
  );
  assert.deepEqual(loudness, { integrated: -16.1, truePeak: -1.4 });
  assert.deepEqual(parseSilences("silence_start: 1.5\nsilence_end: 2.5 | silence_duration: 1\nsilence_start: 4\n"), [
    [1.5, 2.5],
    [4, Infinity],
  ]);
});

test("silence check fails when a voiced window is entirely silent", () => {
  assert.equal(silenceIssue([[0, 1]], [[1, 2]]), null);
  assert.match(silenceIssue([[0, 10]], [[1, 2]]) ?? "", /silent/);
});

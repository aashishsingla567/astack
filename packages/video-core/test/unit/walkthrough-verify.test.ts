import { test } from "bun:test";
import assert from "node:assert/strict";
import type { Marker } from "../../src/markers.ts";
import type { ProbeStream } from "../../src/ffmpeg.ts";
import type { Cue } from "../../src/script.ts";
import {
  MAX_BYTES,
  verifyWalkthrough,
  avIssue,
  codecIssue,
  durationIssue,
  errorIssue,
  loudnessIssue,
  parseLoudness,
  parseSilences,
  silenceIssue,
  sizeIssue,
  stepsIssue,
} from "../../src/verify.ts";

const canvas = { width: 1280, height: 720, fps: 30 };
const video: ProbeStream = {
  codec_type: "video",
  codec_name: "h264",
  pix_fmt: "yuv420p",
  width: 1280,
  height: 720,
  avg_frame_rate: "30/1",
};

test("missing inputs fail each dependent check", async () => {
  const checks = await verifyWalkthrough(import.meta.dir, "full");
  assert.equal(checks.length, 9);
  assert.ok(checks.every((c) => !c.ok && c.detail.includes("could not run")));
});

test("codec check fails on the wrong codec and passes on the EDL canvas", () => {
  assert.equal(codecIssue([video], canvas, false), null);
  assert.match(codecIssue([{ ...video, avg_frame_rate: "0/0" }], canvas, false) ?? "", /fps/);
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
  const withRunningLines = parseLoudness(
    "t: 0.4  TARGET:-23 LUFS  M: -70.0 S: -70.0  I: -70.0 LUFS  LRA: 0.0 LU  FTPK: -inf dBFS\n" +
      "Summary:\n\n  Integrated loudness:\n    I:         -16.0 LUFS\n\n  True peak:\n    Peak:       -1.6 dBFS\n",
  );
  assert.deepEqual(withRunningLines, { integrated: -16, truePeak: -1.6 });
  assert.throws(() => parseLoudness("I: -16.0 LUFS\nTrue peak:\n Peak: -1.0 dBFS\n"), /no summary/);
  assert.deepEqual(parseSilences("silence_start: 1.5\nsilence_end: 2.5 | silence_duration: 1\nsilence_start: 4\n"), [
    [1.5, 2.5],
    [4, Infinity],
  ]);
});

test("silence check fails when a voiced window is entirely silent", () => {
  assert.equal(silenceIssue([[0, 1]], [[1, 2]]), null);
  assert.match(silenceIssue([[0, 10]], [[1, 2]]) ?? "", /silent/);
});

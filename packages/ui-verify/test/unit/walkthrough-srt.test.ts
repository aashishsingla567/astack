import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildSrt, captionsFrom, chapterList, chapterMetadata, wrapText } from "../../src/walkthrough/srt.ts";

test("SRT writes exact timestamps and wraps captions at 42 characters", () => {
  const text = "word ".repeat(12).trim();
  const srt = buildSrt([{ text, startMs: 3723004, endMs: 3725000 }]);
  assert.equal(
    srt,
    "1\n01:02:03,004 --> 01:02:05,000\nword word word word word word word word\nword word word word\n",
  );
});

test("SRT rounds frame-grid times to whole milliseconds", () => {
  assert.equal(
    buildSrt([{ text: "a", startMs: 2433 + 1 / 3, endMs: 3666 + 2 / 3 }]),
    "1\n00:00:02,433 --> 00:00:03,667\na\n",
  );
});

test("SRT cues run in order and each cue has a length", () => {
  const first = { text: "a", startMs: 0, endMs: 1000 };
  assert.equal(
    buildSrt([first, { text: "b", startMs: 1000, endMs: 2000 }]),
    "1\n00:00:00,000 --> 00:00:01,000\na\n\n2\n00:00:01,000 --> 00:00:02,000\nb\n",
  );
  assert.throws(
    () => buildSrt([first, { text: "b", startMs: 500, endMs: 900 }]),
    /cue 2 timing is not monotonic/,
  );
  assert.throws(() => buildSrt([{ text: "a", startMs: 5, endMs: 5 }]), /cue 1 timing is not monotonic/);
});

test("captions start after the lead and end when the voice ends", () => {
  assert.deepEqual(captionsFrom([{ text: "a", outStartMs: 1000, voiceMs: 500 }], 400), [
    { text: "a", startMs: 1400, endMs: 1900 },
  ]);
});

test("wrapText keeps lines within 42 characters unless one word is longer", () => {
  const long = "x".repeat(50);
  assert.deepEqual(wrapText(`hi ${long} there`), ["hi", long, "there"]);
  assert.ok(wrapText("word ".repeat(30)).every((line) => line.length <= 42));
});

test("chapter metadata escapes FFMETADATA specials and chapters.txt uses dotted times", () => {
  const meta = chapterMetadata([{ title: "Step 1; keep=this", startMs: 0, endMs: 500 }]);
  assert.equal(
    meta,
    ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Step 1\\; keep\\=this\n",
  );
  assert.equal(chapterList([{ title: "Intro", startMs: 61500 }]), "00:01:01.500 Intro\n");
});

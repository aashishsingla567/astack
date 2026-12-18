import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildSrt, chapterList, chapterMetadata, parseSrt, wrapText } from "../../src/walkthrough/srt.ts";

test("SRT wraps captions at 42 characters and keeps timestamps exact", () => {
  const text = "word ".repeat(12).trim();
  const srt = buildSrt([{ text, startMs: 3723004, endMs: 3725000 }]);
  assert.match(srt, /^1\n01:02:03,004 --> 01:02:05,000\n/);
  const block = parseSrt(srt)[0];
  assert.ok(block);
  assert.equal(block.startMs, 3723004);
  assert.equal(block.endMs, 3725000);
  assert.ok(block.lines.every((line) => line.length <= 42));
  assert.equal(block.lines.join(" "), text);
});

test("wrapText keeps a word longer than the width on its own line", () => {
  const long = "x".repeat(50);
  assert.deepEqual(wrapText(`hi ${long} there`), ["hi", long, "there"]);
});

test("chapter metadata escapes FFMETADATA specials and chapters.txt uses dotted times", () => {
  const meta = chapterMetadata([{ title: "Step 1; keep=this", startMs: 0, endMs: 500 }]);
  assert.equal(
    meta,
    ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=500\ntitle=Step 1\\; keep\\=this\n",
  );
  assert.equal(chapterList([{ title: "Intro", startMs: 61500 }]), "00:01:01.500 Intro\n");
});

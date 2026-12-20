import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { command, hash, writeJSON } from "automation-core/runtime";
import { verifyWalkthrough } from "video-core/verify";
import { annotate } from "../../src/annotate.ts";

async function packaged(root: string, name: string, color: string, size: string) {
  const run = path.join(root, name);
  await fs.mkdir(run);
  const file = path.join(run, "review.mp4");
  await command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", `color=${color}:s=${size}:d=1`, "-c:v", "libx264", file]);
  const sha256 = hash(await fs.readFile(file));
  await writeJSON(path.join(run, "result.json"), { review: { sha256 } });
  await writeJSON(path.join(run, "review.json"), {
    sha256, duration: 1, mapping: [{
      kind: "source", caseId: "SAVE", reviewStart: 0.2, reviewEnd: 1,
      source: "deleted.webm", sourceSha256: "original", sourceStart: 0, sourceEnd: 0.8,
    }],
  });
  return { run, file, sha256 };
}

test("annotate edits only a separate copy, even after raw captures are gone", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-"));
  try {
    const before = await packaged(dir, "old", "red", "320x180");
    const after = await packaged(dir, "new", "blue", "640x360");
    const options = { dir, run: after.run, before: before.run };
    const highlight = { x: 0.25, y: 0.25, width: 0.5, height: 0.25 };
    const cues = [
      { id: "before", step: "before/SAVE", say: "Before", label: "Wrong", highlight, point: { x: 0.76, y: 0.5 }, showAfterMs: 300 },
      { id: "after", step: "after/SAVE", say: "After", label: "Save", keys: ["Ctrl", "S"] },
    ];
    await writeJSON(path.join(dir, "script.json"), { title: "Save", cues });
    await writeJSON(path.join(dir, "theme.json"), { canvas: { width: 320, height: 180, fps: 30 } });
    await writeJSON(path.join(dir, "voice.json"), { kind: "command", argv: ["must-not-run", "{text}", "{out}"] });
    await assert.rejects(annotate({ ...options, dir: before.run }), /outside/);
    await assert.rejects(annotate({ dir, run: after.run }), /before\/SAVE/);
    const { out, voice } = await annotate(options);
    assert.equal(voice, "silent");
    for (const source of [before, after]) assert.equal(hash(await fs.readFile(source.file)), source.sha256);
    const checks = await verifyWalkthrough(dir, "full");
    assert.deepEqual(checks.filter((c) => !c.ok), []);
    const rgb = path.join(dir, "pixels.rgb");
    await command(["ffmpeg", "-v", "error", "-i", path.join(out, "save.mp4"), "-vf",
      "fps=4,format=rgb24", "-f", "rawvideo", rgb]);
    const pixels = await fs.readFile(rgb);
    const pixel = (frame: number, x: number, y: number) => {
      const start = (frame * 320 * 180 + y * 320 + x) * 3;
      return Array.from(pixels.subarray(start, start + 3));
    };
    assert.ok((pixel(0, 160, 60)[0] ?? 0) > 200);
    assert.ok((pixel(8, 160, 60)[2] ?? 0) > 200);
    // The light outline appears after the first 300 ms of the red clip.
    assert.ok((pixel(0, 160, 43)[1] ?? 255) < 50);
    assert.ok((pixel(2, 160, 43)[1] ?? 0) > 100);
    await fs.writeFile(path.join(out, "save.srt"), "1\ninvalid time\nbefore\n\n2\ninvalid time\nafter\n");
    assert.deepEqual((await verifyWalkthrough(dir, "quick")).filter((c) => !c.ok).map((c) => c.name), ["srt"]);
    await fs.appendFile(after.file, "changed");
    await assert.rejects(annotate(options), /does not match/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 20_000);

import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeFilter, probe } from "../../src/ffmpeg.ts";
import { command } from "automation-core/runtime";

test("normalizing a clip preserves duration and produces the requested canvas and frame rate", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-"));
  try {
    const clip = path.join(dir, "clip.mp4");
    await command([
      "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=160x120:r=30:d=0.5",
      "-vf", normalizeFilter(320, 180, 20), "-c:v", "libx264", clip,
    ]);
    const { streams, durationSeconds, durationMs } = await probe(clip);
    assert.equal(durationSeconds, 0.5);
    assert.equal(durationMs, 500);
    assert.equal(streams[0]?.width, 320);
    assert.equal(streams[0]?.height, 180);
    assert.equal(streams[0]?.avg_frame_rate, "20/1");
    assert.equal(streams[0]?.pix_fmt, "yuv420p");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

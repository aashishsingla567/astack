import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { writeJSON } from "../../src/fsutil.ts";
import { command, hash } from "../../src/proc.ts";
import {
  assertVideoProbe,
  computeMaxBitrate,
  MAX_X264_BITRATE,
  encodePngPipe,
  packageVideo,
  verifyEncodedVideo,
} from "../../src/render/encode.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("packageVideo throws instead of swallowing corrupted review.json", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-encode-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "20261217-1200-abcd");
  await fs.mkdir(runDir, { recursive: true });
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [],
  });
  await fs.writeFile(path.join(runDir, "review.json"), "{not-valid-json");

  await assert.rejects(
    packageVideo(runDir),
    (error: unknown) =>
      error instanceof Error &&
      /Invalid .*review\.json:/.test(error.message) &&
      error.cause instanceof SyntaxError,
  );
});

test("packageVideo rethrows non-SyntaxError review.json read failures unchanged", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-encode-eisdir-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "20261217-1200-abcd");
  await fs.mkdir(path.join(runDir, "review.json"), { recursive: true });
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [],
  });

  await assert.rejects(
    packageVideo(runDir),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "EISDIR" &&
      !/^Invalid /.test(error.message),
  );
});

test("assertVideoProbe and verifyEncodedVideo enforce planned frame count equality", async () => {
  const okSummary = await verifyEncodedVideo("/tmp/unused.mp4", 42, {
    probe: async () => ({
      format: { duration: "1.400000" },
      streams: [{ codec_name: "h264", nb_frames: "42" }],
    }),
  });
  assert.deepEqual(okSummary, { duration: 1.4, nbFrames: 42 });

  await assert.rejects(
    verifyEncodedVideo("/tmp/unused.mp4", 42, {
      probe: async () => ({
        format: { duration: "1.366667" },
        streams: [{ codec_name: "h264", nb_frames: "41" }],
      }),
    }),
    /Encoded frame count mismatch: expected 42, got 41/,
  );

  assert.throws(
    () =>
      assertVideoProbe(
        {
          format: { duration: "1.4" },
          streams: [{ codec_name: "h264" }],
        },
        42,
      ),
    /missing nb_frames/,
  );

  assert.throws(
    () =>
      assertVideoProbe(
        {
          format: { duration: "0" },
          streams: [{ codec_name: "h264", nb_frames: "42" }],
        },
        42,
      ),
    /Final video is empty/,
  );
});

test("computeMaxBitrate enforces the 500kbps readability floor", () => {
  assert.equal(computeMaxBitrate(8_000_000, 300, 30), 5_760_000);
  assert.throws(() => computeMaxBitrate(100_000, 600, 30), /Video budget too small/);
  assert.throws(() => computeMaxBitrate(8_000_000, 0, 30), /Cannot encode zero frames/);
  assert.equal(computeMaxBitrate(8_000_000, 1, 30), MAX_X264_BITRATE);
});

test("encodePngPipe converts RGB input with bt709 color matrix within +-3 per channel", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bt709-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const outPath = path.join(root, "solid.mp4");
  const rawPath = path.join(root, "frame0.rgb");

  const width = 32;
  const height = 32;
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 0x33;
    png.data[i + 1] = 0x66;
    png.data[i + 2] = 0xcc;
    png.data[i + 3] = 0xff;
  }
  const pngBuf = PNG.sync.write(png);

  await encodePngPipe({ outPath, fps: 30, plannedFrames: 1 }, async (writeFrame) => {
    await writeFrame(pngBuf);
  });

  await command([
    "ffmpeg",
    "-v",
    "error",
    "-i",
    outPath,
    "-frames:v",
    "1",
    "-vf",
    "scale=in_color_matrix=bt709:in_range=tv",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    rawPath,
  ]);
  const raw = await fs.readFile(rawPath);
  assert.equal(raw.length, width * height * 3);
  const offset = (16 * width + 16) * 3;
  const r = raw[offset];
  const g = raw[offset + 1];
  const b = raw[offset + 2];
  assert.ok(r !== undefined && g !== undefined && b !== undefined);
  assert.ok(Math.abs(r - 0x33) <= 3, `expected R near ${0x33}, got ${r}`);
  assert.ok(Math.abs(g - 0x66) <= 3, `expected G near ${0x66}, got ${g}`);
  assert.ok(Math.abs(b - 0xcc) <= 3, `expected B near ${0xcc}, got ${b}`);
});

test("packageVideo narrows lock errors to EEXIST and rethrows others", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-lock-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const existingRun = path.join(root, "20261218-0100-abcd");
  await fs.mkdir(existingRun, { recursive: true });
  await fs.writeFile(path.join(existingRun, ".packaging.lock"), "busy");

  await assert.rejects(packageVideo(existingRun), /Packaging already running or interrupted/);

  const missingRun = path.join(root, "missing-run");
  await assert.rejects(
    packageVideo(missingRun),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      !/Packaging already running/.test(error.message),
  );
});

test("packageVideo cache shortcut compares effective fps and timing with prior review", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-cache-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));

  const runDir = path.join(root, "20261218-0100-abcd");
  await fs.mkdir(runDir, { recursive: true });
  const mp4Bytes = Buffer.from("synthetic-mp4-bytes");
  await fs.writeFile(path.join(runDir, "review.mp4"), mp4Bytes);
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [],
  });
  await writeJSON(path.join(runDir, "review.json"), {
    path: "review.mp4",
    bytes: mp4Bytes.length,
    duration: 1,
    sha256: hash(mp4Bytes),
    maxBytes: 8_000_000,
    source: "rrweb-replay",
    encoding: "H.264/yuv420p, bt709, no audio",
    processing: "test",
    editing: "test",
    retention: "debug",
    fps: 24,
    timing: "real",
    mapping: [],
  });
  await writeJSON(path.join(runDir, "render.json"), {
    version: 1,
    runId: path.basename(runDir),
    fps: 24,
    frames: 1,
    assetMisses: [],
    unsettled: [],
  });

  // Matching explicit flags hit the cache without re-rendering.
  const cached = await packageVideo(runDir, 8_000_000, { fps: 24, timing: "real" });
  assert.equal(cached.review.fps, 24);
  assert.equal(cached.review.timing, "real");

  // Default call (effective fps=30, timing="skip-idle") must miss the 24/real cache.
  await assert.rejects(packageVideo(runDir), /No cases or replays to render/);
});

import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJSON } from "../../src/fsutil.ts";
import {
  assertVideoProbe,
  computeMaxBitrate,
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
});

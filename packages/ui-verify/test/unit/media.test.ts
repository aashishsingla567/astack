import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJSON } from "../../src/fsutil.ts";
import { packageVideo } from "../../src/media.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("packageVideo throws instead of swallowing corrupted review.json", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-media-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "20261217-1200-abcd");
  await fs.mkdir(runDir, { recursive: true });
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [],
  });
  await fs.writeFile(path.join(runDir, "review.json"), "{not-valid-json");

  // Updated for N6: corrupt review.json wraps the parse error with the file path and preserves cause.
  await assert.rejects(
    packageVideo(runDir),
    (error: unknown) =>
      error instanceof Error &&
      /Invalid .*review\.json:/.test(error.message) &&
      error.cause instanceof SyntaxError,
  );
});

test("packageVideo rethrows non-SyntaxError review.json read failures unchanged", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-media-eisdir-")));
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

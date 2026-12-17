import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { writeBundleFromRecording } from "../../src/bundle.ts";
import { command, hash, readJSON, writeJSON } from "../../src/core.ts";
import { packageVideo } from "../../src/media.ts";
import { launchChromium, renderReplayFrames, renderVideo } from "../../src/render-video.ts";
import { object, parse, string } from "../../src/schema.ts";
import { syntheticRecording } from "./synthetic-replay.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const tmp = async (name: string) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), name));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};
const browserForTest = async () => {
  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  return browser;
};
const frameHashes = async (dir: string) =>
  Promise.all(
    (await fs.readdir(dir))
      .sort()
      .map(async (name) => hash(await fs.readFile(path.join(dir, name)))),
  );

const publishedResultSchema = object({
  review: object({ sha256: string }),
});

test("frames are identical across renders and skip the idle stretch", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-frames-");
  const render = (name: string) =>
    renderReplayFrames(browser, syntheticRecording([300, 5000, 300]), path.join(root, name));
  const [first] = await render("a");
  const [second] = await render("b");
  assert.ok(first);
  assert.ok(second);
  assert.deepEqual(await frameHashes(first.dir), await frameHashes(second.dir));
  assert.equal(first.skippedSeconds, 5);
  // 5.8s of replay, but under 2s of frames at 10 fps.
  assert.ok(first.duration < 2, `${first.duration}s`);
  const distinct = new Set(await frameHashes(first.dir));
  assert.ok(distinct.size >= 4, "every step text must appear");
}, 60_000);

test("render-video turns a replay file into an MP4 with case card and mapping", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-render-");
  const file = path.join(root, "replay.json.gz");
  await fs.writeFile(file, gzipSync(JSON.stringify(syntheticRecording())));
  const out = path.join(root, "out", "replay.mp4");
  const result = await renderVideo(file, out, { browser });
  assert.deepEqual(
    result.mapping.map((m) => m.kind),
    ["case-card", "replay-render"],
  );
  assert.ok(result.duration < result.replaySeconds);
  assert.deepEqual(await fs.readdir(path.dirname(out)), ["replay.mp4"]);
  const probe = await command([
    "ffprobe",
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,width,height",
    "-of",
    "csv=p=0",
    out,
  ]);
  assert.equal(probe.stdout.trim(), "h264,1280,800");
}, 60_000);

test("package renders rrweb cases from their replays, never from native video", async () => {
  const root = await tmp("ui-verify-package-");
  const runDir = path.join(await fs.realpath(root), "1700000000000-abcdef12");
  await fs.mkdir(path.join(runDir, "replays"), { recursive: true });
  const events = gzipSync(JSON.stringify(syntheticRecording()));
  await fs.writeFile(path.join(runDir, "replays/CASE-1.json.gz"), events);
  const replay = {
    provider: "rrweb",
    status: "recorded",
    documents: 1,
    files: { events: "replays/CASE-1.json.gz" },
    sha256: { events: hash(events) },
  };
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [
      { id: "CASE-1", outcome: "passed", replay },
      { id: "CASE-2", outcome: "blocked" },
    ],
  });
  await writeJSON(path.join(runDir, "contract.json"), {
    root: process.cwd(),
    profile: { replay: { provider: "rrweb" }, viewport: { width: 1280, height: 800 } },
  });
  const review = await packageVideo(runDir);
  assert.equal(review.source, "rrweb-replay");
  assert.deepEqual(
    review.mapping.map((m) => m.kind),
    ["case-card", "replay-render", "case-card"],
  );
  const secondMapping = review.mapping[1];
  assert.ok(secondMapping && secondMapping.kind === "replay-render");
  assert.equal(secondMapping.sourceSha256, replay.sha256.events);
  assert.match(review.editing, /not browser pixels/);
  assert.deepEqual((await fs.readdir(runDir)).sort(), [
    "contract.json",
    "replays",
    "result.json",
    "review.json",
    "review.mp4",
  ]);
  const published = parse(
    publishedResultSchema,
    await readJSON(path.join(runDir, "result.json")),
    "published result.json",
  );
  assert.equal(published.review.sha256, review.sha256);
}, 60_000);

test("package refuses a replay changed after the run", async () => {
  const root = await tmp("ui-verify-package-tamper-");
  const runDir = path.join(await fs.realpath(root), "1700000000000-abcdef12");
  await fs.mkdir(path.join(runDir, "replays"), { recursive: true });
  await fs.writeFile(
    path.join(runDir, "replays/CASE-1.json.gz"),
    gzipSync(JSON.stringify(syntheticRecording())),
  );
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [
      {
        id: "CASE-1",
        outcome: "passed",
        replay: {
          files: { events: "replays/CASE-1.json.gz" },
          sha256: { events: "0".repeat(64) },
        },
      },
    ],
  });
  await writeJSON(path.join(runDir, "contract.json"), {
    root: process.cwd(),
    profile: { replay: { provider: "rrweb" } },
  });
  await assert.rejects(packageVideo(runDir), /Replay changed/);
}, 60_000);

test("package renders review video directly from a streamed doc bundle", async () => {
  const root = await tmp("ui-verify-package-bundle-");
  const runDir = path.join(await fs.realpath(root), "1700000000000-abcdef99");
  const caseDir = path.join(runDir, "cases/CASE-1");
  await writeBundleFromRecording(syntheticRecording(), caseDir, { caseId: "CASE-1" });
  const metaBytes = await fs.readFile(path.join(caseDir, "meta.json"));
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [
      {
        id: "CASE-1",
        outcome: "passed",
        replay: {
          files: { bundle: "cases/CASE-1/meta.json" },
          sha256: { bundle: hash(metaBytes) },
        },
      },
    ],
  });
  await writeJSON(path.join(runDir, "contract.json"), {
    root: process.cwd(),
    profile: { replay: { provider: "rrweb" }, viewport: { width: 1280, height: 800 } },
  });
  const review = await packageVideo(runDir);
  assert.equal(review.source, "rrweb-replay");
  const mapping = review.mapping[1];
  assert.ok(mapping && mapping.kind === "replay-render");
  assert.equal(mapping.sourceSha256, hash(metaBytes));
  assert.ok((await fs.readdir(caseDir)).includes("doc-1.jsonl.gz"));
}, 60_000);

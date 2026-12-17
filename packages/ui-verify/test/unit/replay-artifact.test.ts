import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeJSON } from "../../src/fsutil.ts";
import { hash } from "../../src/proc.ts";
import { stageReplayArtifact, replayArtifactComment } from "../../src/replay-artifact.ts";
import { gzipSync } from "node:zlib";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

test("PR artifacts include only hash-verified replay files; readable evidence is inline", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "replay-artifact-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const run = path.join(root, "run"),
    out = path.join(root, "artifact");
  await fs.mkdir(path.join(run, "replays"), { recursive: true });
  const replay = {
    status: "recorded",
    documents: 1,
    files: { player: "", events: "", timeline: "" },
    sha256: { player: "", events: "", timeline: "" },
  };
  const exts = { player: "html", events: "json.gz", timeline: "txt" } as const;
  for (const kind of ["player", "events", "timeline"] as const) {
    const ext = exts[kind];
    const bytes =
      kind === "events"
        ? gzipSync(
            JSON.stringify({
              version: 1,
              provider: "rrweb",
              recorderVersion: "2.2.0",
              documents: [{ documentId: "one", events: [{ type: 2, timestamp: 1 }] }],
            }),
          )
        : Buffer.from(kind === "timeline" ? "Expected 42; observed Saved amount 40\n```\n" : kind);
    replay.files[kind] = `replays/CASE-1.${ext}`;
    replay.sha256[kind] = hash(bytes);
    await fs.writeFile(path.join(run, replay.files[kind]), bytes);
  }
  await fs.writeFile(path.join(run, "auth-state.json"), "must never upload");
  await fs.writeFile(path.join(run, "review.mp4"), "video fixture");
  await writeJSON(path.join(run, "review.json"), { sha256: hash("video fixture"), duration: 3 });
  const result = {
    review: { path: "review.mp4", sha256: hash("video fixture") },
    id: "run-1",
    identity: { dirty: false, head: "verified-head" },
    cases: [{ id: "CASE-1", outcome: "failed", replay }],
  };
  await writeJSON(path.join(run, "result.json"), result);
  const manifest = await stageReplayArtifact(run, out);
  assert.deepEqual((await fs.readdir(out)).sort(), [
    "README.txt",
    "agent-guide.md",
    "automated",
    "replay-index.json",
    "review.mp4",
  ]);
  assert.equal(manifest.entries[0]?.build, "verified-head");
  assert.ok(manifest.video);
  assert.equal(manifest.video.sha256, hash("video fixture"));
  assert.equal(manifest.video.duration, 3);
  const comment = await replayArtifactComment(
    manifest,
    out,
    "https://github.com/owner/repo/actions/runs/1/artifacts/2",
  );
  assert.ok(!comment.includes("#replay="));
  assert.ok(!comment.includes("owner.github.io"));
  assert.match(comment, /Replay files, video and LLM timelines/);
  assert.match(comment, /Saved amount 40/);
  assert.match(comment, /````text/);
  assert.ok(!comment.includes("<details open>"));
  assert.ok(!comment.includes(root));
  await fs.writeFile(path.join(run, replay.files.timeline), "tampered");
  await assert.rejects(stageReplayArtifact(run, path.join(root, "changed")), /changed/);
  replay.files.timeline = "../auth-state.json";
  await writeJSON(path.join(run, "result.json"), result);
  await assert.rejects(stageReplayArtifact(run, path.join(root, "outside")), /path/);
});

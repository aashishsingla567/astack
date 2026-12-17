import { test } from "bun:test";
import assert from "node:assert/strict";
import { stableMarker, composeEvidenceComment } from "../../src/evidence-comment.ts";

test("one comment preserves replay and video regardless of publication order, and drops stale revisions", () => {
  const replay = "Replay artifact https://github.com/owner/repo/actions/runs/1/artifacts/2";
  const video =
    stableMarker + "\nBaseline verified\nhttps://github.com/user-attachments/assets/video";
  let body = composeEvidenceComment("head-one", "", { replay });
  body = composeEvidenceComment("head-one", body, { video });
  assert.equal((body.match(/ui-verify:latest/g) ?? []).length, 1);
  assert.ok(body.indexOf("user-attachments/assets/video") < body.indexOf("<details>"));
  assert.ok(body.indexOf("user-attachments/assets/video") < body.indexOf("Replay artifact"));
  assert.equal((body.match(/user-attachments\/assets\/video/g) ?? []).length, 1);
  assert.match(body, /<details>/);
  assert.match(body, /Baseline verified/);
  assert.equal(composeEvidenceComment("head-one", body, { replay }), body);
  const videoFirst = composeEvidenceComment("head-one", "", { video });
  assert.equal(composeEvidenceComment("head-one", videoFirst, { replay }), body);
  const newer = composeEvidenceComment("head-two", body, { replay: "New artifact" });
  assert.ok(!newer.includes("Baseline verified"));
  assert.ok(!newer.includes("/artifacts/2"));
  assert.ok(!newer.includes("user-attachments"));
});

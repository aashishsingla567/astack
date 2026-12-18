import { test } from "bun:test";
import assert from "node:assert/strict";
import { stableMarker, composeEvidenceComment } from "../../src/evidence-comment.ts";

test("one comment formats the review video and drops stale revisions", () => {
  const video =
    stableMarker + "\nBaseline verified\nhttps://github.com/user-attachments/assets/video";
  const body = composeEvidenceComment("head-one", "", { video });
  assert.equal((body.match(/ui-verify:latest/g) ?? []).length, 1);
  assert.match(body, /\*\*Review video\*\*/);
  assert.ok(body.indexOf("user-attachments/assets/video") < body.indexOf("<details>"));
  assert.equal((body.match(/user-attachments\/assets\/video/g) ?? []).length, 1);
  assert.match(body, /<details>/);
  assert.match(body, /Baseline verified/);
  assert.equal(composeEvidenceComment("head-one", body), body);
  const formatted = body.slice(body.indexOf("**Review video**"), body.indexOf("<!-- ui-verify:video:end"));
  assert.equal(composeEvidenceComment("head-one", "", { video: formatted }), body);
  const newer = composeEvidenceComment("head-two", body);
  assert.ok(!newer.includes("Baseline verified"));
  assert.ok(!newer.includes("user-attachments"));
});

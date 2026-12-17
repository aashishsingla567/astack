import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FPS,
  DEFAULT_END_HOLD_MS,
  formatSkippedBadge,
  inactivePeriodThreshold,
  inactiveSpansFromOffsets,
  planDocumentFrames,
  planOffsets,
  planRunFrames,
  skipPlayMs,
  summarizeDocumentTimeline,
  toReviewFrames,
} from "../../src/render/frames.ts";
import { syntheticRecording } from "../browser/synthetic-replay.ts";

const firstDoc = syntheticRecording([300, 5000, 300]).documents[0];
assert.ok(firstDoc);
const events = firstDoc.events;
const firstEvent = events[0];
assert.ok(firstEvent);
const total = Math.max(...events.map((e) => e.timestamp)) - firstEvent.timestamp;
const docSummary = summarizeDocumentTimeline(0, events);

test("only gaps over the threshold between user inputs are idle", () => {
  assert.equal(inactivePeriodThreshold, 1500);
  const spans = inactiveSpansFromOffsets(docSummary.interactionOffsets, { from: 11 });
  assert.equal(spans.length, 1);
  const [firstSpan] = spans;
  assert.ok(firstSpan);
  assert.equal(firstSpan[1] - firstSpan[0], 5000);
  assert.deepEqual(inactiveSpansFromOffsets(docSummary.interactionOffsets, { from: 11, threshold: 6000 }), []);
});

test("frames step the replay clock deterministically and sample idle time over skipPlayMs", () => {
  assert.equal(DEFAULT_FPS, 30);

  const planAt10 = () =>
    planOffsets(docSummary.interactionOffsets, { from: 11, to: total, fps: 10 }).frames.map(
      (f) => f.replayMs,
    );
  assert.deepEqual(planAt10(), planAt10());
  const offsets10 = planAt10();
  assert.equal(offsets10[0], 11);
  assert.equal(offsets10.at(-1), total);
  assert.deepEqual(
    offsets10,
    [...offsets10].sort((a, b) => a - b),
  );
  const firstIdle = inactiveSpansFromOffsets(docSummary.interactionOffsets, { from: 11 })[0];
  assert.ok(firstIdle);
  const [start, end] = firstIdle;
  const inside10 = offsets10.filter((o) => o > start && o <= end);
  // The 5s gap costs about 500ms of output (5 frames at 10 fps), not 5s.
  assert.ok(Math.abs(inside10.length - (skipPlayMs / 1000) * 10) <= 1, String(inside10.length));
  assert.ok(offsets10.length < 20, `${offsets10.length} frames for ${total}ms`);

  // Also verify default 30 fps determinism, strict monotonicity, and idle sampling.
  const planAt30 = () =>
    planOffsets(docSummary.interactionOffsets, { from: 11, to: total }).frames.map(
      (f) => f.replayMs,
    );
  assert.deepEqual(planAt30(), planAt30());
  const offsets30 = planAt30();
  assert.equal(offsets30[0], 11);
  assert.equal(offsets30.at(-1), total);
  for (let i = 1; i < offsets30.length; i++) {
    const prev = offsets30[i - 1];
    const curr = offsets30[i];
    assert.ok(prev !== undefined && curr !== undefined && curr > prev, "frames must strictly advance");
  }
  const inside30 = offsets30.filter((o) => o > start && o <= end);
  assert.ok(Math.abs(inside30.length - (skipPlayMs / 1000) * 30) <= 2, String(inside30.length));

  // With skipping disabled by a long threshold, every active step is rendered (real time).
  const linear30 = planOffsets(docSummary.interactionOffsets, {
    from: 11,
    to: total,
    threshold: 60_000,
  }).frames.map((f) => f.replayMs);
  assert.ok(linear30.length > 165, `expected >165 frames at 30fps, got ${linear30.length}`);
});

test("real timing vs skip-idle timing and formatSkippedBadge", () => {
  assert.equal(formatSkippedBadge(5000), "+5s skipped");
  assert.equal(formatSkippedBadge(1600), "+1.6s skipped");

  const realPlan = planOffsets([100, 5100], { from: 0, to: 5200, fps: 30, timing: "real" });
  assert.deepEqual(realPlan.spans, []);
  assert.ok(realPlan.frames.every((f) => f.skippedBadge === undefined));
  assert.equal(realPlan.frames[0]?.replayMs, 0);
  assert.equal(realPlan.frames.at(-1)?.replayMs, 5200);
  // ~5.2s at 30fps = ~157 frames.
  assert.ok(realPlan.frames.length >= 156 && realPlan.frames.length <= 158);

  const skippedPlan = planOffsets([100, 5100], {
    from: 0,
    to: 5200,
    fps: 30,
    timing: "skip-idle",
  });
  assert.deepEqual(skippedPlan.spans, [[100, 5100]]);
  const badgeFrames = skippedPlan.frames.filter((f) => f.skippedBadge !== undefined);
  assert.ok(badgeFrames.length > 0);
  assert.ok(badgeFrames.every((f) => f.skippedBadge === "+5s skipped"));
});

test("planDocumentFrames holds endHoldMs=500 past the last event and summarizes interactions", () => {
  const summary = summarizeDocumentTimeline(0, events);
  assert.equal(summary.documentIndex, 0);
  assert.equal(summary.snapshotTimestamp, (events[1]?.timestamp ?? 0));

  const planned = planDocumentFrames(summary, { fps: 30, timing: "skip-idle" });
  assert.equal(DEFAULT_END_HOLD_MS, 500);
  assert.equal(planned.replayStart, 10 / 1000);
  assert.equal(planned.replayEnd, (total + DEFAULT_END_HOLD_MS) / 1000);
  assert.equal(planned.frames.at(-1)?.replayMs, total + DEFAULT_END_HOLD_MS);

  // Strict monotonicity without duplicate consecutive timestamps.
  for (let i = 1; i < planned.frames.length; i++) {
    const prev = planned.frames[i - 1];
    const curr = planned.frames[i];
    assert.ok(prev && curr && curr.replayMs > prev.replayMs);
  }
});

test("planRunFrames aligns case cards, replay frames, NO RECORDING, and mapping", () => {
  const summary = summarizeDocumentTimeline(0, events);
  const runPlan = planRunFrames(
    [
      {
        caseId: "CASE-PASS",
        outcome: "passed",
        documents: [{ documentIndex: 0, sourcePath: "cases/CASE-PASS/doc-1.jsonl.gz", summary }],
      },
      {
        caseId: "CASE-EMPTY",
        outcome: "blocked",
        documents: [],
      },
    ],
    { fps: 30, timing: "skip-idle", cardSeconds: 0.6 },
  );

  const reviewFrames = toReviewFrames(runPlan.steps);
  assert.equal(runPlan.steps.length, reviewFrames.length);
  assert.deepEqual(
    runPlan.mapping.map((m) => m.kind),
    ["case-card", "replay-render", "case-card"],
  );

  const firstCaseCards = runPlan.steps.filter(
    (s) => s.kind === "case-card" && s.caseId === "CASE-PASS",
  );
  assert.equal(firstCaseCards.length, 18);
  assert.ok(firstCaseCards.every((c) => c.kind === "case-card" && c.note === undefined));

  const emptyCards = runPlan.steps.filter(
    (s) => s.kind === "case-card" && s.caseId === "CASE-EMPTY",
  );
  assert.equal(emptyCards.length, 18);
  assert.ok(emptyCards.every((c) => c.kind === "case-card" && c.note === "NO RECORDING"));

  for (const [idx, rf] of reviewFrames.entries()) {
    assert.equal(rf.frame, idx);
    const step = runPlan.steps[idx];
    assert.ok(step);
    assert.equal(rf.kind, step.kind);
    assert.equal(rf.caseId, step.caseId);
  }
});

test("planRunFrames gives consecutive identical caseIds distinct docKeys", () => {
  const summary = summarizeDocumentTimeline(0, events);
  const runPlan = planRunFrames(
    [
      {
        caseId: "CASE-DUP",
        outcome: "passed",
        documents: [{ documentIndex: 0, sourcePath: "cases/a/doc-1.jsonl.gz", summary }],
      },
      {
        caseId: "CASE-DUP",
        outcome: "passed",
        documents: [{ documentIndex: 0, sourcePath: "cases/b/doc-1.jsonl.gz", summary }],
      },
    ],
    { fps: 30, timing: "skip-idle" },
  );

  const docKeys = [
    ...new Set(runPlan.steps.filter((s) => s.kind === "replay").map((s) => s.docKey)),
  ];
  assert.deepEqual(docKeys, ["0:CASE-DUP:0", "1:CASE-DUP:0"]);
});

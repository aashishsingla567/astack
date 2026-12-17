import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  frameOffsets,
  inactiveSpans,
  inactivePeriodThreshold,
  skipPlayMs,
} from "../../src/replay-skip.ts";
import { syntheticRecording } from "../browser/synthetic-replay.ts";

const firstDoc = syntheticRecording([300, 5000, 300]).documents[0];
assert.ok(firstDoc);
const events = firstDoc.events;
const firstEvent = events[0];
assert.ok(firstEvent);
const total = Math.max(...events.map((e) => e.timestamp)) - firstEvent.timestamp;

test("only gaps over the threshold between user inputs are idle", () => {
  assert.equal(inactivePeriodThreshold, 1500);
  const spans = inactiveSpans(events, { from: 11 });
  assert.equal(spans.length, 1);
  const [firstSpan] = spans;
  assert.ok(firstSpan);
  assert.equal(firstSpan[1] - firstSpan[0], 5000);
  assert.deepEqual(inactiveSpans(events, { from: 11, threshold: 6000 }), []);
});

test("frames step the replay clock deterministically and sample idle time over skipPlayMs", () => {
  const plan = () => frameOffsets(events, { from: 11, to: total, fps: 10 });
  assert.deepEqual(plan(), plan());
  const offsets = plan();
  assert.equal(offsets[0], 11);
  assert.equal(offsets.at(-1), total);
  assert.deepEqual(
    offsets,
    [...offsets].sort((a, b) => a - b),
  );
  const firstIdle = inactiveSpans(events, { from: 11 })[0];
  assert.ok(firstIdle);
  const [start, end] = firstIdle;
  const inside = offsets.filter((o) => o > start && o <= end);
  // The 5s gap costs about 500ms of output (5 frames), not 5s.
  assert.ok(Math.abs(inside.length - (skipPlayMs / 1000) * 10) <= 1, String(inside.length));
  assert.ok(offsets.length < 20, `${offsets.length} frames for ${total}ms`);
  // With skipping disabled by a long threshold, every 100ms is rendered.
  assert.ok(frameOffsets(events, { from: 11, to: total, threshold: 60_000 }).length > 55);
});

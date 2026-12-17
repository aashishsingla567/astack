import { test } from "bun:test";
import assert from "node:assert/strict";
import { planReplaySteps } from "../../src/replay-steps.ts";
import type { Recording, RrwebEvent } from "../../src/schemas.ts";

const marker = (timestamp: number, payload: Record<string, unknown>): RrwebEvent => ({
  type: 5,
  timestamp,
  data: { tag: "ui-verify", payload },
});
const recording = (): Recording => ({
  version: 1,
  provider: "rrweb",
  source: "automated",
  documents: [
    {
      documentId: "one",
      url: "http://localhost/",
      events: [
        { type: 2, timestamp: 1000, data: {} },
        marker(1010, { kind: "state", text: "Account Save account" }),
        marker(1100, { kind: "click", target: "Save account" }),
        marker(1150, { kind: "state", text: "Account Save account Saved amount 40" }),
        marker(1300, { kind: "click", target: "Next" }),
        marker(1400, { kind: "state", text: "Receipt" }),
        marker(1600, { kind: "end" }),
      ],
    },
  ],
});

test("factual descriptions and frame windows do not absorb the next action", () => {
  const report = planReplaySteps(recording());
  assert.equal(report.steps.length, 2);
  const [save, next] = report.steps;
  assert.ok(save);
  assert.ok(next);
  assert.equal(save.before.timestamp, 1099);
  assert.equal(save.after.timestamp, 1299);
  assert.equal(save.before.checkpoint?.timestamp, 1010);
  assert.equal(save.after.checkpoint?.timestamp, 1150);
  assert.equal(
    save.description,
    'Clicked "Save account". Recorded page text added "Saved amount 40".',
  );
  assert.ok(!save.description.includes("Receipt"));
  assert.ok(!save.description.includes("42"));
  assert.equal(next.after.timestamp, 1600);
  assert.match(report.selection, /does not establish causality/);
});

test("partial data, missing snapshots/checkpoints, ambiguous timing and selection caps stay explicit", () => {
  const r = recording();
  r.truncated = true;
  const doc = r.documents[0];
  assert.ok(doc);
  doc.events.splice(0, 2);
  let report = planReplaySteps(r, { maxSteps: 1 });
  const firstStep = report.steps[0];
  assert.ok(firstStep);
  assert.equal(firstStep.before.available, false);
  assert.match(firstStep.before.reason ?? "", /snapshot missing/);
  assert.match(firstStep.description, /checkpoint is missing/);
  assert.match(report.limitations.join(" "), /capture limit/);
  assert.match(report.limitations.join(" "), /showing 1 of 2/);
  const thirdEvent = doc.events[2];
  assert.ok(thirdEvent);
  thirdEvent.timestamp = 1100;
  report = planReplaySteps(r);
  const updatedFirstStep = report.steps[0];
  assert.ok(updatedFirstStep);
  assert.match(updatedFirstStep.limitations.join(" "), /share a timestamp/);
  assert.equal(updatedFirstStep.after.available, false);
  assert.throws(() => planReplaySteps(r, { maxSteps: 0 }), /maxSteps/);
});

test("input markers record raw input values without masking", () => {
  const inputRecording: Recording = {
    version: 1,
    provider: "rrweb",
    source: "automated",
    documents: [
      {
        documentId: "input-doc",
        url: "http://localhost/",
        events: [
          { type: 2, timestamp: 1000, data: {} },
          marker(1010, { kind: "state", text: "Account name" }),
          marker(1100, { kind: "input", target: "Account name", value: "Demo" }),
          marker(1200, { kind: "end" }),
        ],
      },
    ],
  };
  const report = planReplaySteps(inputRecording);
  assert.equal(report.steps.length, 1);
  const [typed] = report.steps;
  assert.ok(typed);
  assert.deepEqual(typed.action, { kind: "input", target: "Account name", value: "Demo" });
  assert.equal(
    typed.description,
    'Input "Demo" on "Account name". No change between the available page-text checkpoints.',
  );
  assert.ok(!typed.description.includes("value masked"));
});

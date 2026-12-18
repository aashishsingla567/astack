import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { writeBundleFromRecording } from "../../src/bundle.ts";
import { writeJSON } from "../../src/fsutil.ts";
import {
  parseDprOption,
  parseOffsetsList,
  planReplaySteps,
  resolveCaseIdentity,
  runSteps,
} from "../../src/query.ts";
import { prepareCaseRender } from "../../src/render/session.ts";
import { parse, replayStepPlanSchema, stepsJsonSchema, type Recording, type RrwebEvent } from "../../src/schemas.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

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

test("runSteps works on a bare bundle with no HTML files and parseOffsetsList/parseDprOption validate flags", async () => {
  assert.deepEqual(parseOffsetsList("0, 500, 1250"), [0, 500, 1250]);
  assert.throws(() => parseOffsetsList(""), /--at/);
  assert.throws(() => parseOffsetsList("0,-1"), /--at/);
  assert.equal(parseDprOption("2"), 2);
  assert.throws(() => parseDprOption("0"), /--dpr/);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-bare-steps-unit-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "case-bare");
  const outDir = path.join(root, "out");

  const bareRec: Recording = {
    version: 1,
    provider: "rrweb",
    source: "automated",
    caseId: "CASE-BARE",
    documents: [
      {
        documentId: "doc-bare",
        url: "http://localhost/",
        events: [
          { type: 2, timestamp: 1000, data: {} },
          marker(1100, { kind: "state", text: "Static view" }),
          marker(1200, { kind: "end" }),
        ],
      },
    ],
  };
  await writeBundleFromRecording(bareRec, bundleDir, { caseId: "CASE-BARE" });

  const entries = await fs.readdir(bundleDir);
  assert.equal(entries.some((e) => e.endsWith(".html")), false);

  const res = await runSteps({ casePath: bundleDir, outDir });
  assert.equal(res.exitCode, 0);
  const preparedFromBundle = await prepareCaseRender([{ outcome: "recorded", source: bundleDir }]);
  assert.equal(preparedFromBundle.cases[0]?.caseId, "CASE-BARE");
  assert.equal(preparedFromBundle.docLoaders.has("0:CASE-BARE:0"), true);
  assert.equal(res.steps, 0);
  assert.equal(res.lines.at(-1), "RESULT 0 steps");
  const onDiskPlan = parse(
    replayStepPlanSchema,
    JSON.parse(await fs.readFile(res.stepsJson, "utf8")),
    "steps.json",
  );
  assert.equal(onDiskPlan.caseId, "CASE-BARE");
  const md = await fs.readFile(res.stepsMd, "utf8");
  assert.match(md, /^# Replay step evidence/m);
  assert.match(md, /recording SHA-256:/);

  const stepsJsonBase = {
    exitCode: 2,
    outDir,
    stepsJson: res.stepsJson,
    stepsMd: res.stepsMd,
    steps: 0,
    totalMarkers: 0,
    recordingSha256: res.recordingSha256,
    assetMisses: [],
    plan: onDiskPlan,
  };

  assert.doesNotThrow(() =>
    parse(
      stepsJsonSchema,
      {
        ...stepsJsonBase,
        unsettled: [{ stepId: "step-001", phase: "before", reason: "image decode timed out" }],
      },
      "steps --json",
    ),
  );
  assert.throws(
    () =>
      parse(
        stepsJsonSchema,
        {
          ...stepsJsonBase,
          unsettled: [{ frame: 0, reason: "image decode timed out" }],
        },
        "steps --json legacy frame",
      ),
    /stepId/,
  );
});

test("prepareCaseRender and resolveCaseIdentity derive the same caseId from a .json recording file", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-json-caseid-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const jsonPath = path.join(root, "foo.json");
  const jsonGzPath = path.join(root, "bar.json.gz");
  const rec: Recording = {
    version: 1,
    provider: "rrweb",
    source: "automated",
    caseId: "CASE-1",
    documents: [
      {
        documentId: "doc-1",
        url: "http://localhost/",
        events: [
          { type: 2, timestamp: 1000, data: {} },
          marker(1100, { kind: "end" }),
        ],
      },
    ],
  };
  await writeJSON(jsonPath, rec);
  await fs.writeFile(jsonGzPath, gzipSync(JSON.stringify(rec)));

  const identity = await resolveCaseIdentity(jsonPath);
  const prepared = await prepareCaseRender([{ outcome: "recorded", source: jsonPath }]);
  assert.equal(identity.caseId, "foo");
  assert.equal(prepared.cases[0]?.caseId, "foo");
  assert.equal(prepared.cases[0]?.caseId, identity.caseId);
  assert.equal(prepared.docLoaders.has("0:foo:0"), true);

  const gzIdentity = await resolveCaseIdentity(jsonGzPath);
  const gzPrepared = await prepareCaseRender([{ outcome: "recorded", source: jsonGzPath }]);
  assert.equal(gzIdentity.caseId, "bar");
  assert.equal(gzPrepared.cases[0]?.caseId, "bar");
  assert.equal(gzPrepared.cases[0]?.caseId, gzIdentity.caseId);
  assert.equal(gzPrepared.docLoaders.has("0:bar:0"), true);
});

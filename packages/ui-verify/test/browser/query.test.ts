import type { BrowserContext } from "@playwright/test";
import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { writeBundleFromRecording } from "../../src/bundle.ts";
import { command, hash } from "../../src/proc.ts";
import { launchChromium } from "../../src/project.ts";
import { openRenderViewer, runFrames, runSteps } from "../../src/query.ts";
import {
  framesJsonSchema,
  parse,
  replayStepPlanSchema,
  stepsJsonSchema,
  type Recording,
  type RrwebEvent,
} from "../../src/schemas.ts";
import { syntheticRecording } from "./synthetic-replay.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const distCliPath = path.join(packageDir, "dist/cli.js");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const tmp = async (prefix: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

const browserForTest = async () => {
  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  return browser;
};

function recordingWithMarkers(): Recording {
  const base = syntheticRecording([400, 400]);
  const doc = base.documents[0];
  assert.ok(doc);
  const start = doc.events[0]?.timestamp ?? 1_000_000;
  const marker = (timestamp: number, payload: Record<string, unknown>): RrwebEvent => ({
    type: 5,
    timestamp,
    data: { tag: "ui-verify", payload },
  });
  const events: RrwebEvent[] = [
    ...doc.events.slice(0, 2),
    marker(start + 50, { kind: "state", text: "step 0" }),
    ...doc.events.slice(2, 4),
    marker(start + 150, { kind: "click", target: "Next" }),
    marker(start + 160, { kind: "state", text: "step 1" }),
    ...doc.events.slice(4),
  ].sort((a, b) => a.timestamp - b.timestamp);
  return {
    ...base,
    documents: [{ ...doc, events }],
  };
}

test("frames renders distinct PNGs per offset, matches byte-for-byte on repeat, honors --dpr, and rejects past-end offsets", async () => {
  await fs.access(distCliPath);
  const browser = await browserForTest();
  const root = await tmp("ui-verify-frames-");
  const bundleDir = path.join(root, "case-frames");
  const rec = syntheticRecording([400, 400]);
  await writeBundleFromRecording(rec, bundleDir, { caseId: "CASE-FRAMES" });

  const outA = path.join(root, "out-a");
  const outB = path.join(root, "out-b");
  const first = await runFrames({
    casePath: bundleDir,
    offsets: [10, 600],
    outDir: outA,
    browser,
  });
  assert.equal(first.exitCode, 0);
  assert.equal(first.frames.length, 2);
  assert.equal(first.lines.at(-1), "RESULT 2 frames rendered");

  const png10 = await fs.readFile(first.frames[0]?.path ?? "");
  const png600 = await fs.readFile(first.frames[1]?.path ?? "");
  assert.notEqual(hash(png10), hash(png600));

  const second = await runFrames({
    casePath: bundleDir,
    offsets: [600, 600],
    outDir: outB,
    browser,
  });
  assert.equal(second.exitCode, 0);
  const repeatA = await fs.readFile(second.frames[0]?.path ?? "");
  const repeatB = await fs.readFile(second.frames[1]?.path ?? "");
  assert.equal(Buffer.compare(png600, repeatA), 0);
  assert.equal(Buffer.compare(repeatA, repeatB), 0);

  const hiDpr = await runFrames({
    casePath: bundleDir,
    offsets: [10],
    dpr: 2,
    outDir: path.join(root, "out-dpr2"),
    browser,
  });
  const decodedHi = PNG.sync.read(await fs.readFile(hiDpr.frames[0]?.path ?? ""));
  assert.equal(decodedHi.width, 1280);
  assert.equal(decodedHi.height, 800);

  await assert.rejects(
    runFrames({
      casePath: bundleDir,
      offsets: [0],
      outDir: path.join(root, "out-early"),
      browser,
    }),
    /before the first snapshot of document 0/,
  );

  await assert.rejects(
    runFrames({
      casePath: bundleDir,
      offsets: [999_999],
      outDir: path.join(root, "out-bad"),
      browser,
    }),
    /past the end of document 0/,
  );

  // CLI --json contract via built dist/cli.js under Node.
  const cliOut = path.join(root, "out-cli");
  const cliRes = await command(
    ["node", distCliPath, "frames", bundleDir, "--at", "10,600", "--out", cliOut, "--json"],
    { cwd: packageDir },
  );
  assert.equal(cliRes.code, 0);
  const parsedCli = parse(framesJsonSchema, JSON.parse(cliRes.stdout), "frames --json");
  assert.equal(parsedCli.frames.length, 2);
  assert.equal(Buffer.compare(await fs.readFile(parsedCli.frames[0]?.path ?? ""), png10), 0);
}, 60_000);

function slowImageRecording(withAction = false): Recording {
  const start = 1_000_000;
  return {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-slow",
    caseId: "CASE-SLOW",
    source: "automated",
    documents: [
      {
        documentId: "doc-slow",
        url: "http://fixture.test/",
        events: [
          { type: 4, timestamp: start, data: { href: "http://fixture.test/", width: 320, height: 240 } },
          {
            type: 2,
            timestamp: start + 10,
            data: {
              node: {
                type: 0,
                id: 1,
                childNodes: [
                  { type: 1, id: 2, name: "html", publicId: "", systemId: "" },
                  {
                    type: 2,
                    id: 3,
                    tagName: "html",
                    attributes: {},
                    childNodes: [
                      { type: 2, id: 4, tagName: "head", attributes: {}, childNodes: [] },
                      {
                        type: 2,
                        id: 5,
                        tagName: "body",
                        attributes: {},
                        childNodes: [
                          {
                            type: 2,
                            id: 6,
                            tagName: "img",
                            attributes: { src: "https://slow-frame.invalid/photo.png" },
                            childNodes: [],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
              initialOffset: { left: 0, top: 0 },
            },
          },
          ...(withAction
            ? [
                {
                  type: 5,
                  timestamp: start + 50,
                  data: { tag: "ui-verify", payload: { kind: "click", target: "Photo" } },
                },
              ]
            : []),
          { type: 5, timestamp: start + 100, data: { tag: "ui-verify", payload: { kind: "end" } } },
        ],
      },
    ],
  };
}

const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function installSlowImageRoute(context: BrowserContext): Promise<void> {
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  context.on("close", () => {
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
  });
  await context.route("https://slow-frame.invalid/**", (route) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (closed) return;
      void route.fulfill({ status: 200, contentType: "image/png", body: ONE_BY_ONE_PNG });
    }, 150);
    timers.add(timer);
  });
}

test("frames reports unsettled frames with NOTE lines and exits 2", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-frames-unsettled-");
  const bundleDir = path.join(root, "case-slow");
  await writeBundleFromRecording(slowImageRecording(false), bundleDir, { caseId: "CASE-SLOW" });

  const res = await runFrames({
    casePath: bundleDir,
    offsets: [20],
    outDir: path.join(root, "out"),
    browser,
    settleTimeoutMs: 1,
    installAssetRoutes: installSlowImageRoute,
  });
  assert.equal(res.exitCode, 2);
  assert.ok(res.unsettled.length > 0);
  assert.ok(res.lines.some((l) => /^NOTE frame 0 unsettled: /.test(l)));
  assert.match(res.lines.at(-1) ?? "", /^RESULT undecidable \(1 unsettled frame\)$/);
}, 60_000);

test("frames writes unique filenames per doc and offset so two --doc values do not overwrite", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-frames-multidoc-");
  const bundleDir = path.join(root, "case-multidoc");
  const baseDoc = syntheticRecording([200]).documents[0];
  assert.ok(baseDoc);
  const start = baseDoc.events[0]?.timestamp ?? 1_000_000;
  const makeDoc = (index: number, label: string) => ({
    ...baseDoc,
    documentId: `doc-${index}`,
    events: [
      { type: 4, timestamp: start, data: { href: "http://fixture.test/", width: 320, height: 240 } },
      {
        type: 2,
        timestamp: start + 10,
        data: {
          node: {
            type: 0,
            id: 1,
            childNodes: [
              { type: 1, id: 2, name: "html", publicId: "", systemId: "" },
              {
                type: 2,
                id: 3,
                tagName: "html",
                attributes: {},
                childNodes: [
                  { type: 2, id: 4, tagName: "head", attributes: {}, childNodes: [] },
                  {
                    type: 2,
                    id: 5,
                    tagName: "body",
                    attributes: {},
                    childNodes: [
                      {
                        type: 2,
                        id: 6,
                        tagName: "p",
                        attributes: { style: "font:48px sans-serif" },
                        childNodes: [{ type: 3, id: 7, textContent: label }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          initialOffset: { left: 0, top: 0 },
        },
      },
      { type: 5, timestamp: start + 300, data: { tag: "ui-verify", payload: { kind: "end" } } },
    ],
  });
  await writeBundleFromRecording(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      caseId: "CASE-MULTI",
      documents: [makeDoc(0, "doc zero"), makeDoc(1, "doc one")],
    },
    bundleDir,
    { caseId: "CASE-MULTI" },
  );

  const doc0 = await runFrames({ casePath: bundleDir, offsets: [100], doc: 0, browser });
  const doc1 = await runFrames({ casePath: bundleDir, offsets: [100], doc: 1, browser });
  const path0 = doc0.frames[0]?.path;
  const path1 = doc1.frames[0]?.path;
  assert.ok(path0 && path1);
  assert.notEqual(path0, path1);
  assert.equal(path.basename(path0), "doc0-100ms.png");
  assert.equal(path.basename(path1), "doc1-100ms.png");
  const bytes0 = await fs.readFile(path0);
  const bytes1 = await fs.readFile(path1);
  assert.notEqual(hash(bytes0), hash(bytes1));
}, 60_000);

test("steps maps unsettled frames to step id and phase, marks reason, emits NOTE naming step-001, and exits 2", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-steps-unsettled-");
  const bundleDir = path.join(root, "case-steps-slow");
  await writeBundleFromRecording(slowImageRecording(true), bundleDir, { caseId: "CASE-SLOW" });

  const outDir = path.join(root, "steps-slow-out");
  const res = await runSteps({
    casePath: bundleDir,
    outDir,
    browser,
    settleTimeoutMs: 1,
    installAssetRoutes: installSlowImageRoute,
  });
  assert.equal(res.exitCode, 2);
  assert.ok(res.unsettled.length > 0);
  assert.equal(res.unsettled[0]?.stepId, "step-001");
  assert.equal(res.unsettled[0]?.phase, "before");
  assert.ok(res.lines.some((l) => /^NOTE step-001 (before|after) unsettled: /.test(l)));
  assert.match(res.lines.at(-1) ?? "", /^RESULT undecidable \(\d+ unsettled frames?\)$/);

  const firstStep = res.plan.steps[0];
  assert.ok(firstStep);
  assert.ok(firstStep.before.image);
  assert.match(firstStep.before.reason ?? "", /^Frame did not settle: /);
  await fs.access(path.join(outDir, firstStep.before.image.path));

  const md = await fs.readFile(res.stepsMd, "utf8");
  assert.match(md, /Frame did not settle:/);

  const parsed = parse(
    stepsJsonSchema,
    {
      exitCode: res.exitCode,
      outDir: res.outDir,
      stepsJson: res.stepsJson,
      stepsMd: res.stepsMd,
      steps: res.steps,
      totalMarkers: res.totalMarkers,
      recordingSha256: res.recordingSha256,
      assetMisses: res.assetMisses,
      unsettled: res.unsettled,
      plan: res.plan,
    },
    "steps unsettled result",
  );
  assert.equal(parsed.unsettled[0]?.stepId, "step-001");
}, 60_000);

test("steps writes steps.json, steps.md, and step PNGs from a bare bundle with no HTML", async () => {
  await fs.access(distCliPath);
  const browser = await browserForTest();
  const root = await tmp("ui-verify-steps-bare-");
  const bundleDir = path.join(root, "case-steps");
  await writeBundleFromRecording(recordingWithMarkers(), bundleDir, { caseId: "CASE-STEPS" });

  const entries = await fs.readdir(bundleDir);
  assert.equal(entries.some((e) => e.endsWith(".html")), false);

  const outDir = path.join(root, "steps-out");
  const res = await runSteps({ casePath: bundleDir, outDir, browser });
  assert.equal(res.exitCode, 0);
  assert.equal(res.steps, 1);
  assert.equal(res.lines.at(-1), "RESULT 1 step");

  const parsedPlan = parse(
    replayStepPlanSchema,
    JSON.parse(await fs.readFile(res.stepsJson, "utf8")),
    "steps.json",
  );
  const firstStep = parsedPlan.steps[0];
  assert.ok(firstStep);
  assert.ok(firstStep.before.image);
  assert.ok(firstStep.after.image);
  const beforePng = await fs.readFile(path.join(outDir, firstStep.before.image.path));
  const afterPng = await fs.readFile(path.join(outDir, firstStep.after.image.path));
  assert.notEqual(hash(beforePng), hash(afterPng));

  const md = await fs.readFile(res.stepsMd, "utf8");
  assert.match(md, /!\[before reconstructed frame\]\(screenshots\/step-001-before\.png\)/);
  assert.match(md, /!\[after reconstructed frame\]\(screenshots\/step-001-after\.png\)/);

  // Also test CLI invocation under Node.
  const cliOut = path.join(root, "steps-cli");
  const cliRes = await command(
    ["node", distCliPath, "steps", bundleDir, "--out", cliOut, "--json"],
    { cwd: packageDir },
  );
  assert.equal(cliRes.code, 0);
  const parsedJson = parse(stepsJsonSchema, JSON.parse(cliRes.stdout), "steps --json");
  assert.equal(parsedJson.steps, 1);
}, 60_000);

test("open renders the production page with a range-input scrubber that seeks and toggles play/pause", async () => {
  const browser = await browserForTest();
  const rec = syntheticRecording([300, 300]);
  const viewer = await openRenderViewer({ source: rec, browser });
  cleanups.push(() => viewer.close());

  const page = viewer.session.page;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  const scrub = page.locator("#viewer-scrub");
  const toggle = page.locator("#viewer-toggle");
  await scrub.waitFor();
  assert.equal(await scrub.getAttribute("type"), "range");
  const maxMs = Number(await scrub.getAttribute("max"));
  assert.ok(maxMs > 0, `expected scrubber max > 0, got ${maxMs}`);

  const readReplayText = async () =>
    page.evaluate(() => {
      const iframe = document.querySelector("#replayer-root iframe");
      return iframe instanceof HTMLIFrameElement
        ? (iframe.contentDocument?.body?.textContent?.trim() ?? "")
        : "";
    });

  assert.equal(await readReplayText(), "step 0");

  // Move scrubber to the end offset and fire input event to seek.
  await scrub.fill(String(maxMs));
  await page.waitForFunction(() => {
    const iframe = document.querySelector("#replayer-root iframe");
    return iframe instanceof HTMLIFrameElement && iframe.contentDocument?.body?.textContent?.includes("step 3");
  });
  assert.equal(await readReplayText(), "step 3");

  // Move scrubber back to 0 and verify it seeks back to the initial snapshot.
  await scrub.fill("0");
  await page.waitForFunction(() => {
    const iframe = document.querySelector("#replayer-root iframe");
    return iframe instanceof HTMLIFrameElement && iframe.contentDocument?.body?.textContent?.includes("step 0");
  });
  assert.equal(await readReplayText(), "step 0");

  // Toggle Play / Pause button.
  assert.equal(await toggle.textContent(), "Play");
  await toggle.click();
  assert.equal(await toggle.textContent(), "Pause");
  await toggle.click();
  assert.deepEqual(pageErrors, []);
  assert.equal(await toggle.textContent(), "Play");
}, 60_000);

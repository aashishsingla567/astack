import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { gzipSync } from "node:zlib";
import {
  bundleBlobsDir,
  readBundleAsRecording,
  readBundleBlobs,
  writeBundleFromRecording,
} from "../../src/bundle.ts";
import { attachCapture } from "../../src/capture/attach.ts";
import { writeJSON } from "../../src/fsutil.ts";
import { command, hash, readJSON } from "../../src/proc.ts";
import { launchChromium } from "../../src/project.ts";
import { runFrames } from "../../src/query.ts";
import { packageVideo, runVideo } from "../../src/render/encode.ts";
import { RENDER_ORIGIN, RENDER_PAGE_URL, renderPageDocument } from "../../src/render/page.ts";
import { renderRecordingToPngs, renderFrameStream } from "../../src/render/session.ts";
import {
  checkJsonSchema,
  packagedReviewMetadataSchema,
  parse,
  renderReportSchema,
  videoJsonSchema,
  z,
  type Recording,
} from "../../src/schemas.ts";
import { snapshotDocument, syntheticRecording } from "./synthetic-replay.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const distCliPath = path.join(packageDir, "dist/cli.js");
const fixtureDir = path.join(packageDir, "examples/fixture");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const tmp = async (name: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), name));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

const browserForTest = async () => {
  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  return browser;
};

const publishedResultSchema = z.object({
  review: z.object({ sha256: z.string() }),
});

const ffprobeStreamSchema = z.object({
  format: z.object({ duration: z.string() }),
  streams: z
    .array(
      z.object({
        codec_name: z.string(),
        pix_fmt: z.string().optional(),
        color_space: z.string().optional(),
        width: z.number(),
        height: z.number(),
        nb_frames: z.string(),
      }),
    )
    .min(1),
});

async function ffprobeVideo(videoPath: string) {
  const res = await command([
    "ffprobe",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "format=duration:stream=codec_name,pix_fmt,color_space,width,height,nb_frames",
    "-of",
    "json",
    videoPath,
  ]);
  return parse(ffprobeStreamSchema, JSON.parse(res.stdout), `ffprobe ${videoPath}`);
}

async function setupFixtureCopy(prefix: string): Promise<string> {
  const root = await tmp(prefix);
  await fs.cp(fixtureDir, root, { recursive: true });
  await fs.rm(path.join(root, ".ui-verify"), { recursive: true, force: true });
  await writeJSON(path.join(root, "package.json"), { type: "module" });

  const nm = path.join(root, "node_modules");
  await fs.mkdir(path.join(nm, "@aashishsingla567"), { recursive: true });
  for (const entry of await fs.readdir(path.join(packageDir, "node_modules"))) {
    if (entry === "@aashishsingla567") continue;
    await fs.symlink(
      path.join(packageDir, "node_modules", entry),
      path.join(nm, entry),
      "dir",
    );
  }
  await fs.symlink(packageDir, path.join(nm, "@aashishsingla567", "ui-verify"), "dir");
  return root;
}

test("double render is byte-identical, reuses clean frames, and renders the +Ns skipped badge", async () => {
  const browser = await browserForTest();
  const rec = syntheticRecording([300, 5000, 300]);

  const first = await renderRecordingToPngs(browser, rec, {
    fps: 24,
    includeCard: false,
  });
  const second = await renderRecordingToPngs(browser, rec, {
    fps: 24,
    includeCard: false,
  });

  const hashesOne = first.frames.map((png) => hash(png));
  const hashesTwo = second.frames.map((png) => hash(png));
  assert.deepEqual(hashesOne, hashesTwo);
  assert.equal(first.result.frames, first.prepared.plan.steps.length);
  assert.ok(first.result.reusedFrames > 0, `expected reused frames, got ${first.result.reusedFrames}`);
  assert.deepEqual(first.result.assetMisses, []);
  assert.deepEqual(first.result.unsettled, []);

  // Verify the "+5s skipped" badge frame differs from the exact same replayMs without the badge,
  // and only inside the top-right badge region.
  const badgeStepIndex = first.prepared.plan.steps.findIndex(
    (s) => s.kind === "replay" && s.skippedBadge === "+5s skipped",
  );
  assert.ok(badgeStepIndex > 0, "expected a +5s skipped badge frame");
  const badgeStep = first.prepared.plan.steps[badgeStepIndex];
  assert.ok(badgeStep && badgeStep.kind === "replay");
  const unbadgedFrames: Buffer[] = [];
  await renderFrameStream(
    browser,
    {
      ...first.prepared,
      plan: {
        ...first.prepared.plan,
        steps: [
          {
            frame: 0,
            kind: "replay",
            caseId: badgeStep.caseId,
            doc: badgeStep.doc,
            docKey: badgeStep.docKey,
            replayMs: badgeStep.replayMs,
          },
        ],
      },
    },
    (png) => {
      unbadgedFrames.push(png);
    },
  );
  const badgeFrame = first.frames[badgeStepIndex];
  const unbadgedFrame = unbadgedFrames[0];
  assert.ok(badgeFrame && unbadgedFrame);
  assert.notEqual(hash(badgeFrame), hash(unbadgedFrame));

  const badgedPng = PNG.sync.read(badgeFrame);
  const unbadgedPng = PNG.sync.read(unbadgedFrame);
  assert.equal(badgedPng.width, unbadgedPng.width);
  assert.equal(badgedPng.height, unbadgedPng.height);
  let badgeRegionDiffs = 0;
  let outsideBadgeDiffs = 0;
  for (let y = 0; y < badgedPng.height; y++) {
    for (let x = 0; x < badgedPng.width; x++) {
      const idx = (y * badgedPng.width + x) * 4;
      const differs =
        badgedPng.data[idx] !== unbadgedPng.data[idx] ||
        badgedPng.data[idx + 1] !== unbadgedPng.data[idx + 1] ||
        badgedPng.data[idx + 2] !== unbadgedPng.data[idx + 2];
      if (!differs) continue;
      if (y < 60 && x >= badgedPng.width - 220) badgeRegionDiffs++;
      else outsideBadgeDiffs++;
    }
  }
  assert.ok(badgeRegionDiffs > 0, "expected pixel differences inside the skip-badge rect");
  assert.equal(outsideBadgeDiffs, 0, "expected identical pixels outside the skip-badge rect");

  const distinct = new Set(hashesOne);
  assert.ok(distinct.size >= 4, `expected at least 4 distinct frames, got ${distinct.size}`);
}, 60_000);

test("recorded viewport and DPR render unclamped above 1920x1080 and DPR=2", async () => {
  const browser = await browserForTest();
  const base = syntheticRecording([100]);
  const baseDoc = base.documents[0];
  assert.ok(baseDoc);
  const start = baseDoc.events[0]?.timestamp ?? 1_000_000;
  const metaEvent = {
    type: 4,
    timestamp: start,
    data: { href: "http://fixture.test/", width: 1980, height: 1120 },
  };
  const deviceEvent = {
    type: 5,
    timestamp: start + 5,
    data: {
      tag: "ui-verify",
      payload: { kind: "device", dpr: 2, viewport: { width: 1980, height: 1120 } },
    },
  };
  const snapshot = baseDoc.events[1];
  assert.ok(snapshot);
  const rest = baseDoc.events.slice(2);
  const hiResRec: Recording = {
    ...base,
    documents: [
      {
        ...baseDoc,
        events: [metaEvent, deviceEvent, snapshot, ...rest],
      },
    ],
  };

  const rendered = await renderRecordingToPngs(browser, hiResRec, {
    fps: 24,
    includeCard: false,
    endHoldMs: 0,
  });
  assert.equal(rendered.prepared.width, 1980);
  assert.equal(rendered.prepared.height, 1120);
  assert.equal(rendered.prepared.dpr, 2);
  const firstPng = rendered.frames[0];
  assert.ok(firstPng);
  const decoded = PNG.sync.read(firstPng);
  assert.equal(decoded.width, 3960);
  assert.equal(decoded.height, 2240);
}, 60_000);

test("CSP, stripHandlers, and sealed network block injection canaries and record assetMisses", async () => {
  const browser = await browserForTest();
  const start = 1_000_000;
  const canaryRec: Recording = {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-canary",
    caseId: "CASE-CANARY",
    source: "automated",
    documents: [
      snapshotDocument(
        start,
        [
          {
            type: 2,
            id: 6,
            tagName: "img",
            attributes: {
              id: "canary-img",
              src: "https://off-route.invalid/pixel.png",
              onerror: "window.__canary('img')",
            },
            childNodes: [],
          },
          {
            type: 2,
            id: 7,
            tagName: "a",
            attributes: {
              id: "canary-link",
              href: "javascript:window.__canary('href')",
            },
            childNodes: [{ type: 3, id: 8, textContent: "Canary Link" }],
          },
        ],
        {
          documentId: "doc-canary",
          extraEvents: [
            {
              type: 3,
              timestamp: start + 120,
              data: {
                source: 0,
                texts: [],
                attributes: [{ id: 6, attributes: { onerror: "window.__canary('mut')" } }],
                removes: [],
                adds: [],
              },
            },
            {
              type: 5,
              timestamp: start + 200,
              data: { tag: "ui-verify", payload: { kind: "end" } },
            },
          ],
        },
      ),
    ],
  };

  // Part A: drive the render page directly with an exposed Playwright canary binding.
  const bundle = await renderPageDocument({ width: 640, height: 400 });
  const context = await browser.newContext({
    viewport: { width: 640, height: 400 },
    serviceWorkers: "block",
  });
  cleanups.push(() => context.close());

  const canaryCalls: string[] = [];
  await context.exposeBinding("__canary", (_source, label: unknown) => {
    canaryCalls.push(String(label));
  });

  const abortedUrls: string[] = [];
  const docNdjson = canaryRec.documents[0]?.events.map((e) => JSON.stringify(e)).join("\n") ?? "";
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith(RENDER_ORIGIN)) {
      await route.fallback();
      return;
    }
    abortedUrls.push(url);
    await route.abort("blockedbyclient");
  });
  await context.route(`${RENDER_ORIGIN}/events/**`, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/x-ndjson", body: docNdjson });
  });
  await context.route(RENDER_PAGE_URL, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { "content-security-policy": bundle.csp },
      body: bundle.html,
    });
  });

  const page = await context.newPage();
  await page.goto(RENDER_PAGE_URL, { waitUntil: "domcontentloaded" });
  // Separate evaluate calls, as the session makes them, so rrweb's deferred snapshot rebuild runs first.
  await page.evaluate(async () => {
    const api = window.uiVerifyRender;
    if (!api) throw new Error("missing render api");
    await api.loadDocument("doc-0");
  });
  await page.waitForFunction(() => {
    const iframe = document.querySelector("#replayer-root iframe");
    return iframe instanceof HTMLIFrameElement && iframe.contentDocument?.getElementById("canary-img") !== null;
  });
  const attrs = await page.evaluate(async () => {
    const api = window.uiVerifyRender;
    if (!api) throw new Error("missing render api");
    api.seek(150);
    const iframe = document.querySelector("#replayer-root iframe");
    const doc = iframe instanceof HTMLIFrameElement ? iframe.contentDocument : null;
    const img = doc?.getElementById("canary-img");
    const link = doc?.getElementById("canary-link");
    if (!img || !link) {
      throw new Error(`canary elements missing after seek: img=${Boolean(img)} link=${Boolean(link)}`);
    }
    if (link && "click" in link && typeof link.click === "function") {
      link.click();
    }
    const strippedImgOnerror = img?.getAttribute("onerror") ?? null;
    const strippedLinkHref = link?.getAttribute("href") ?? null;

    // Bypass stripHandlers after load by injecting onerror directly and dispatching error so CSP is tested alone.
    const win = doc?.defaultView;
    const cspBlocked =
      doc && img && win
        ? await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 500);
            doc.addEventListener(
              "securitypolicyviolation",
              () => {
                clearTimeout(timer);
                resolve(true);
              },
              { once: true },
            );
            img.setAttribute("onerror", "window.__canary('csp-img')");
            img.dispatchEvent(new win.Event("error"));
          })
        : false;

    return {
      imgOnerror: strippedImgOnerror,
      linkHref: strippedLinkHref,
      directOnerrorAttr: img?.getAttribute("onerror") ?? null,
      cspBlocked,
    };
  });
  assert.equal(attrs.imgOnerror, null);
  assert.equal(attrs.linkHref, null);
  assert.equal(attrs.directOnerrorAttr, "window.__canary('csp-img')");
  assert.equal(attrs.cspBlocked, true, "expected CSP violation when executing inline onerror");
  assert.deepEqual(canaryCalls, []);
  assert.ok(abortedUrls.includes("https://off-route.invalid/pixel.png"));

  // Part B: renderRecordingToPngs counts the off-route asset request in result.assetMisses.
  const rendered = await renderRecordingToPngs(browser, canaryRec, {
    fps: 24,
    includeCard: false,
    endHoldMs: 0,
  });
  assert.ok(rendered.result.assetMisses.includes("https://off-route.invalid/pixel.png"));
}, 60_000);

test("packageVideo and runVideo render streamed bundles with case cards and reject tampered docs", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-package-bundle-");
  const runDir = path.join(await fs.realpath(root), "20261217-1200-abcd1234");
  const caseDir = path.join(runDir, "cases/CASE-1");
  await writeBundleFromRecording(syntheticRecording([300, 3000]), caseDir, { caseId: "CASE-1" });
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
      { id: "CASE-2", outcome: "blocked" },
    ],
  });
  await writeJSON(path.join(runDir, "contract.json"), {
    root: process.cwd(),
    profile: { replay: { provider: "rrweb" } },
  });

  const videoRes = await runVideo({ runDir, browser, fps: 24 });
  assert.equal(videoRes.exitCode, 0);
  assert.equal(videoRes.lines.at(-1), "RESULT 1 video encoded");
  assert.equal(videoRes.review.fps, 24);
  assert.equal(videoRes.review.timing, "skip-idle");
  assert.deepEqual(
    videoRes.review.mapping.map((m) => m.kind),
    ["case-card", "replay-render", "case-card"],
  );
  assert.equal(videoRes.review.frames?.length, videoRes.render.frames);
  assert.deepEqual(videoRes.render.unsettled, []);
  assert.deepEqual(videoRes.render.assetMisses, []);

  const probe = await ffprobeVideo(path.join(runDir, "review.mp4"));
  assert.equal(probe.streams[0]?.codec_name, "h264");
  assert.equal(probe.streams[0]?.pix_fmt, "yuv420p");
  assert.equal(probe.streams[0]?.color_space, "bt709");
  assert.equal(Number(probe.streams[0]?.nb_frames), videoRes.render.frames);

  const published = parse(
    publishedResultSchema,
    await readJSON(path.join(runDir, "result.json")),
    "published result.json",
  );
  assert.equal(published.review.sha256, videoRes.review.sha256);

  // Tampering with doc-1.jsonl.gz fails loudly even when meta.json matches sha256.
  const firstLine = JSON.stringify({ type: 2, timestamp: 1, data: {} }) + "\n";
  await fs.writeFile(path.join(caseDir, "doc-1.jsonl.gz"), gzipSync(firstLine));
  await fs.rm(path.join(runDir, "review.mp4"), { force: true });
  await assert.rejects(packageVideo(runDir, 8_000_000, { browser }), /Replay changed/);
}, 60_000);

test("runVideo records unsettled frames in render.json, emits NOTE lines, and exits 2", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-unsettled-");
  const runDir = path.join(await fs.realpath(root), "20261217-1201-abcd1234");
  const start = 1_000_000;
  const slowImgRec: Recording = {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-unsettled",
    caseId: "CASE-SLOW",
    source: "automated",
    documents: [
      snapshotDocument(
        start,
        [
          {
            type: 2,
            id: 6,
            tagName: "img",
            attributes: { src: "https://slow-asset.invalid/photo.png" },
            childNodes: [],
          },
        ],
        {
          documentId: "doc-slow",
          extraEvents: [
            {
              type: 5,
              timestamp: start + 150,
              data: { tag: "ui-verify", payload: { kind: "end" } },
            },
          ],
        },
      ),
    ],
  };

  const caseDir = path.join(runDir, "cases/CASE-SLOW");
  await writeBundleFromRecording(slowImgRec, caseDir, { caseId: "CASE-SLOW" });
  const metaBytes = await fs.readFile(path.join(caseDir, "meta.json"));
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [
      {
        id: "CASE-SLOW",
        outcome: "passed",
        replay: {
          files: { bundle: "cases/CASE-SLOW/meta.json" },
          sha256: { bundle: hash(metaBytes) },
        },
      },
    ],
  });
  await writeJSON(path.join(runDir, "contract.json"), {
    root: process.cwd(),
    profile: { replay: { provider: "rrweb" } },
  });

  const ONE_BY_ONE_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const res = await runVideo({
    runDir,
    browser,
    fps: 24,
    settleTimeoutMs: 1,
    installAssetRoutes: async (context) => {
      let closed = false;
      const timers = new Set<ReturnType<typeof setTimeout>>();
      context.on("close", () => {
        closed = true;
        for (const t of timers) clearTimeout(t);
        timers.clear();
      });
      await context.route("https://slow-asset.invalid/**", (route) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (closed) return;
          void route.fulfill({
            status: 200,
            contentType: "image/png",
            body: ONE_BY_ONE_PNG,
          });
        }, 150);
        timers.add(timer);
      });
    },
  });

  assert.equal(res.exitCode, 2);
  assert.ok(res.render.unsettled.length > 0);
  assert.ok(res.lines.some((line) => /^NOTE frame \d+ unsettled: /.test(line)));
  assert.match(res.lines.at(-1) ?? "", /^RESULT undecidable \(\d+ unsettled frames?\)$/);

  const diskRender = parse(
    renderReportSchema,
    await readJSON(path.join(runDir, "render.json")),
    "render.json",
  );
  assert.equal(diskRender.unsettled.length, res.render.unsettled.length);
}, 60_000);

test("fixture E2E encodes valid skip-idle and real-timing MP4s with exact ffprobe frame counts", async () => {
  await fs.access(distCliPath);
  const root = await setupFixtureCopy("ui-verify-fixture-video-");

  const checkRes = await command(["node", distCliPath, "check", "--json"], { cwd: root });
  assert.equal(checkRes.code, 0);
  const checkJson = parse(checkJsonSchema, JSON.parse(checkRes.stdout), "check --json");
  assert.equal(checkJson.counts.passed, 3);

  const skipRun = await command(["node", distCliPath, "video", checkJson.runDir, "--json"], {
    cwd: root,
  });
  assert.equal(skipRun.code, 0);
  const skipJson = parse(videoJsonSchema, JSON.parse(skipRun.stdout), "video skip-idle --json");
  const skipReview = parse(
    packagedReviewMetadataSchema,
    await readJSON(path.join(checkJson.runDir, "review.json")),
    "review.json",
  );
  const skipRender = parse(
    renderReportSchema,
    await readJSON(path.join(checkJson.runDir, "render.json")),
    "render.json",
  );
  assert.equal(skipJson.exitCode, 0);
  assert.equal(skipReview.fps, 30);
  assert.equal(skipReview.timing, "skip-idle");
  assert.equal(skipRender.unsettled.length, 0);
  assert.equal(skipReview.frames?.length, skipRender.frames);

  const skipProbe = await ffprobeVideo(path.join(checkJson.runDir, "review.mp4"));
  assert.equal(skipProbe.streams[0]?.codec_name, "h264");
  assert.equal(skipProbe.streams[0]?.pix_fmt, "yuv420p");
  assert.equal(skipProbe.streams[0]?.color_space, "bt709");
  assert.equal(Number(skipProbe.streams[0]?.nb_frames), skipRender.frames);

  const realRun = await command(
    ["node", distCliPath, "video", checkJson.runDir, "--timing", "real", "--fps", "24", "--json"],
    { cwd: root },
  );
  assert.equal(realRun.code, 0);
  const realJson = parse(videoJsonSchema, JSON.parse(realRun.stdout), "video real --json");
  const realReview = parse(
    packagedReviewMetadataSchema,
    await readJSON(path.join(checkJson.runDir, "review.json")),
    "review.json",
  );
  const realRender = parse(
    renderReportSchema,
    await readJSON(path.join(checkJson.runDir, "render.json")),
    "render.json",
  );
  assert.equal(realJson.exitCode, 0);
  assert.equal(realReview.fps, 24);
  assert.equal(realReview.timing, "real");
  assert.equal(realRender.fps, 24);
  assert.equal(realRender.unsettled.length, 0);
  assert.equal(realReview.frames?.length, realRender.frames);

  const realProbe = await ffprobeVideo(path.join(checkJson.runDir, "review.mp4"));
  assert.equal(realProbe.streams[0]?.codec_name, "h264");
  assert.equal(realProbe.streams[0]?.pix_fmt, "yuv420p");
  assert.equal(realProbe.streams[0]?.color_space, "bt709");
  assert.equal(Number(realProbe.streams[0]?.nb_frames), realRender.frames);
}, 120_000);

test("full-snapshot canvas with rr_dataURL renders its solid colour on frame 0", async () => {
  const browser = await browserForTest();
  const canvasPng = new PNG({ width: 64, height: 64 });
  for (let i = 0; i < canvasPng.data.length; i += 4) {
    canvasPng.data[i] = 0xe0;
    canvasPng.data[i + 1] = 0x40;
    canvasPng.data[i + 2] = 0x20;
    canvasPng.data[i + 3] = 0xff;
  }
  const dataUrl = `data:image/png;base64,${PNG.sync.write(canvasPng).toString("base64")}`;
  const start = 1_000_000;
  const rec: Recording = {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-canvas",
    caseId: "CASE-CANVAS",
    source: "automated",
    documents: [
      snapshotDocument(
        start,
        [
          {
            type: 2,
            id: 6,
            tagName: "canvas",
            attributes: {
              id: "snap-canvas",
              width: "64",
              height: "64",
              style: "display:block",
              rr_dataURL: dataUrl,
            },
            childNodes: [],
          },
        ],
        {
          documentId: "doc-canvas",
          width: 320,
          height: 240,
          bodyAttributes: { style: "margin:0;padding:0" },
          extraEvents: [
            {
              type: 5,
              timestamp: start + 100,
              data: { tag: "ui-verify", payload: { kind: "end" } },
            },
          ],
        },
      ),
    ],
  };

  // The first seek must report the canvas the initial snapshot rebuild drew, so settle waits for it.
  const bundle = await renderPageDocument({ width: 320, height: 240 });
  const context = await browser.newContext({
    viewport: { width: 320, height: 240 },
    serviceWorkers: "block",
  });
  cleanups.push(() => context.close());
  const docNdjson = rec.documents[0]?.events.map((e) => JSON.stringify(e)).join("\n") ?? "";
  await context.route("**/*", (route) => route.abort("blockedbyclient"));
  await context.route(`${RENDER_ORIGIN}/events/**`, (route) =>
    route.fulfill({ status: 200, contentType: "application/x-ndjson", body: docNdjson }),
  );
  await context.route(RENDER_PAGE_URL, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { "content-security-policy": bundle.csp },
      body: bundle.html,
    }),
  );
  const page = await context.newPage();
  await page.goto(RENDER_PAGE_URL, { waitUntil: "domcontentloaded" });
  // Separate evaluate calls, as the session makes them, so rrweb's deferred snapshot rebuild runs first.
  await page.evaluate(async () => {
    const api = window.uiVerifyRender;
    if (!api) throw new Error("missing render api");
    await api.loadDocument("doc-0");
  });
  await page.waitForFunction(() => {
    const iframe = document.querySelector("#replayer-root iframe");
    return iframe instanceof HTMLIFrameElement && iframe.contentDocument?.querySelector("canvas") !== null;
  });
  const firstSeek = await page.evaluate(() => {
    const api = window.uiVerifyRender;
    if (!api) throw new Error("missing render api");
    return api.seek(0);
  });
  assert.deepEqual(firstSeek.touchedCanvases, [6]);

  const rendered = await renderRecordingToPngs(browser, rec, {
    fps: 24,
    includeCard: false,
    endHoldMs: 0,
  });
  assert.deepEqual(rendered.result.unsettled, []);
  const frame0 = rendered.frames[0];
  assert.ok(frame0);
  const decoded = PNG.sync.read(frame0);
  const canvasIdx = (32 * decoded.width + 32) * 4;
  assert.equal(decoded.data[canvasIdx], 0xe0);
  assert.equal(decoded.data[canvasIdx + 1], 0x40);
  assert.equal(decoded.data[canvasIdx + 2], 0x20);
  const outsideIdx = (150 * decoded.width + 150) * 4;
  assert.equal(decoded.data[outsideIdx], 0xff);
  assert.equal(decoded.data[outsideIdx + 1], 0xff);
  assert.equal(decoded.data[outsideIdx + 2], 0xff);
}, 60_000);

test("runVideo pads odd device widths at DPR 1.5 and exits 0", async () => {
  const browser = await browserForTest();
  const root = await tmp("ui-verify-dpr-odd-");
  const runDir = path.join(await fs.realpath(root), "20261218-0100-abcd1234");
  const base = syntheticRecording([100]);
  const baseDoc = base.documents[0];
  assert.ok(baseDoc);
  const start = baseDoc.events[0]?.timestamp ?? 1_000_000;
  const metaEvent = {
    type: 4,
    timestamp: start,
    data: { href: "http://fixture.test/", width: 1350, height: 800 },
  };
  const deviceEvent = {
    type: 5,
    timestamp: start + 5,
    data: {
      tag: "ui-verify",
      payload: { kind: "device", dpr: 1.5, viewport: { width: 1350, height: 800 } },
    },
  };
  const snapshot = baseDoc.events[1];
  assert.ok(snapshot);
  const oddRec: Recording = {
    ...base,
    documents: [
      {
        ...baseDoc,
        events: [metaEvent, deviceEvent, snapshot, ...baseDoc.events.slice(2)],
      },
    ],
  };

  const caseDir = path.join(runDir, "cases/CASE-ODD");
  await writeBundleFromRecording(oddRec, caseDir, { caseId: "CASE-ODD" });
  const metaBytes = await fs.readFile(path.join(caseDir, "meta.json"));
  await writeJSON(path.join(runDir, "result.json"), {
    id: path.basename(runDir),
    runDir,
    cases: [
      {
        id: "CASE-ODD",
        outcome: "passed",
        replay: {
          files: { bundle: "cases/CASE-ODD/meta.json" },
          sha256: { bundle: hash(metaBytes) },
        },
      },
    ],
  });

  const res = await runVideo({ runDir, browser, fps: 24 });
  assert.equal(res.exitCode, 0);
  const probe = await ffprobeVideo(path.join(runDir, "review.mp4"));
  const stream = probe.streams[0];
  assert.ok(stream);
  assert.equal(stream.width % 2, 0);
  assert.equal(stream.width, 2026);
  assert.equal(stream.height, 1200);
  assert.equal(Number(stream.nb_frames), res.render.frames);
}, 60_000);

test("capturing URL.createObjectURL stores sha256 blobs/ sidecars and replays them offline with zero assetMisses", async () => {
  const bundleDir = await tmp("ui-verify-blob-capture-");
  const browser = await browserForTest();
  const context = await browser.newContext({
    viewport: { width: 320, height: 200 },
    serviceWorkers: "block",
  });
  cleanups.push(() => context.close());

  const capture = await attachCapture(context, {
    bundleDir,
    caseId: "CASE-BLOB",
    runId: "run-blob-e2e",
  });

  const page = await context.newPage();
  const html = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:#ffffff}
    #img-box{display:block;width:60px;height:60px}
    #css-box{width:60px;height:60px;background-size:cover}
  </style></head><body>
    <img id="img-box" width="60" height="60">
    <div id="css-box"></div>
    <script>
      const svg1 = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="rgb(220, 40, 40)"/></svg>';
      const blob1 = new Blob([svg1], { type: "image/svg+xml" });
      window.__blobUrl1 = URL.createObjectURL(blob1);
      document.getElementById("img-box").src = window.__blobUrl1;

      window.__triggerSecondBlob = () => {
        const svg2 = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="rgb(30, 80, 230)"/></svg>';
        const blob2 = new Blob([svg2], { type: "image/svg+xml" });
        const url2 = URL.createObjectURL(blob2);
        document.getElementById("css-box").style.backgroundImage = 'url("' + url2 + '")';
        URL.revokeObjectURL(url2);
      };
    </script>
  </body></html>`;

  await page.route("http://blob-fixture.test/**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: html,
    });
  });

  await page.goto("http://blob-fixture.test/");
  await page.waitForFunction(() => {
    const img = document.getElementById("img-box");
    return img instanceof HTMLImageElement && img.complete && img.naturalWidth === 60;
  });
  await page.evaluate(() => {
    const fn: unknown = Reflect.get(window, "__triggerSecondBlob");
    if (typeof fn === "function") fn();
  });
  await page.waitForTimeout(150);

  await capture.stop();
  await context.close();

  const recording = await readBundleAsRecording(bundleDir);
  const blobFiles = await fs.readdir(bundleBlobsDir(bundleDir));
  assert.equal(blobFiles.length, 2, `expected 2 sha256 blobs on disk, got ${blobFiles.join(",")}`);
  const verifiedBlobs = await readBundleBlobs(bundleDir, blobFiles);
  assert.equal(verifiedBlobs.size, 2);

  const doc = recording.documents[0];
  assert.ok(doc && doc.events.length > 0);
  const firstTs = doc.events[0]?.timestamp ?? 0;
  const lastTs = doc.events.at(-1)?.timestamp ?? firstTs;
  const renderOffsetMs = Math.max(0, lastTs - firstTs);

  const framesOut = await runFrames({
    casePath: bundleDir,
    offsets: [renderOffsetMs],
    browser,
  });
  assert.equal(framesOut.exitCode, 0, framesOut.text);
  assert.deepEqual(framesOut.assetMisses, []);

  const pngPath = framesOut.frames[0]?.path;
  assert.ok(pngPath);
  const png = PNG.sync.read(await fs.readFile(pngPath));
  assert.equal(png.width, 320);
  assert.equal(png.height, 200);

  // Top box (#img-box at y=30, x=30): red (220, 40, 40) from SVG Blob 1.
  const redIdx = (30 * png.width + 30) * 4;
  assert.ok((png.data[redIdx] ?? 0) > 190);
  assert.ok((png.data[redIdx + 1] ?? 255) < 70);
  assert.ok((png.data[redIdx + 2] ?? 255) < 70);

  // Second box (#css-box at y=90, x=30): blue (30, 80, 230) from dynamically revoked SVG Blob 2.
  const blueIdx = (90 * png.width + 30) * 4;
  assert.ok((png.data[blueIdx] ?? 255) < 60);
  assert.ok((png.data[blueIdx + 1] ?? 255) < 110);
  assert.ok((png.data[blueIdx + 2] ?? 0) > 190);
}, 60_000);

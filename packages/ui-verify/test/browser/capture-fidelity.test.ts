import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { IncrementalSource } from "rrweb";
import {
  bundleBlobsDir,
  bundleHarPath,
  readBundleAsRecording,
  readBundleBlobs,
  readBundleHar,
  readBundleMeta,
  writeBundleFromRecording,
} from "../../src/bundle.ts";
import { attachCapture } from "../../src/capture/attach.ts";
import { launchChromium } from "../../src/project.ts";
import { runFrames } from "../../src/query.ts";
import { openRenderSession, prepareCaseRender } from "../../src/render/session.ts";
import { isRecord } from "../../src/util.ts";
import { snapshotDocument } from "./synthetic-replay.ts";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fontFixturePath = path.join(packageDir, "examples/deviations/assets/fixture-mono.woff2");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function makeSolidPng(r: number, g: number, b: number, size = 40): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test("captures remote img, css background, webfont (@font-face + dynamic FontFace), and blob img, then renders offline under render CSP with zero assetMisses", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-fid-all-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "case");
  await fs.mkdir(bundleDir, { recursive: true });

  const woff2Bytes = await fs.readFile(fontFixturePath);
  const bgPng = makeSolidPng(20, 170, 160);
  const remotePng = makeSolidPng(210, 20, 60);

  let remoteClosed = false;
  const remoteServer = http.createServer((req, res) => {
    if (req.url === "/remote.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(remotePng);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() =>
    remoteClosed ? undefined : new Promise<void>((resolve) => remoteServer.close(() => resolve())),
  );
  const remoteAddr = remoteServer.address();
  assert.ok(remoteAddr && typeof remoteAddr !== "string");
  const remoteOrigin = `http://127.0.0.1:${remoteAddr.port}`;

  let mainClosed = false;
  const mainServer = http.createServer((req, res) => {
    if (req.url === "/bg.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(bgPng);
      return;
    }
    if (req.url === "/assets/fixture-mono.woff2") {
      res.writeHead(200, { "content-type": "font/woff2" });
      res.end(woff2Bytes);
      return;
    }
    if (req.url === "/font-bytes.bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(woff2Bytes);
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-fid123'; style-src 'unsafe-inline' 'self'; ` +
        `img-src 'self' ${remoteOrigin} blob:; font-src 'self' ${remoteOrigin} blob:; connect-src 'self'`,
    });
    res.end(`<!doctype html><html><head><style>
      @font-face { font-family: "CorpusCss"; src: url("/assets/fixture-mono.woff2") format("woff2"); }
      html,body { margin: 0; padding: 0; background: #ffffff; }
      #remote-img, #bg-div, #blob-img { display: block; width: 40px; height: 40px; }
      #bg-div { background-image: url("/bg.png"); background-size: cover; }
      .sample { font-size: 26px; line-height: 36px; height: 36px; color: #111111; margin: 0; }
      #font-css { font-family: "CorpusCss", serif; }
      #font-dyn-har { font-family: "DynHarFont", serif; }
      #font-dyn-blob { font-family: "DynBlobFont", serif; }
    </style></head><body>
      <img id="remote-img" src="${remoteOrigin}/remote.png" width="40" height="40">
      <div id="bg-div"></div>
      <img id="blob-img" width="40" height="40">
      <div id="font-css" class="sample">Wide 0123</div>
      <div id="font-dyn-har" class="sample">Wide 0123</div>
      <div id="font-dyn-blob" class="sample">Wide 0123</div>
      <script nonce="fid123">
        window.__addDynamicAssets = async () => {
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="rgb(230, 160, 10)"/></svg>';
          const imgBlob = new Blob([svg], { type: "image/svg+xml" });
          document.getElementById("blob-img").src = URL.createObjectURL(imgBlob);

          const fontBytes = await fetch("/font-bytes.bin").then((r) => r.arrayBuffer());
          const fontBlob = new Blob([fontBytes], { type: "font/woff2" });
          const fontBlobUrl = URL.createObjectURL(fontBlob);

          const harFace = new FontFace(
            "DynHarFont",
            "url(" + location.origin + "/assets/fixture-mono.woff2)",
          );
          await harFace.load();
          document.fonts.add(harFace);

          const blobFace = new FontFace("DynBlobFont", "url(" + fontBlobUrl + ")");
          await blobFace.load();
          document.fonts.add(blobFace);

          await document.fonts.ready;
          return [...document.fonts].map((f) => ({ family: f.family, status: f.status }));
        };
      </script>
    </body></html>`);
  });
  await new Promise<void>((resolve) => mainServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() =>
    mainClosed ? undefined : new Promise<void>((resolve) => mainServer.close(() => resolve())),
  );
  const mainAddr = mainServer.address();
  assert.ok(mainAddr && typeof mainAddr !== "string");
  const mainOrigin = `http://127.0.0.1:${mainAddr.port}`;

  const browser = await launchChromium();
  cleanups.push(() => browser.close());

  const context = await browser.newContext({
    viewport: { width: 420, height: 260 },
    bypassCSP: true,
    serviceWorkers: "block",
    recordHar: {
      path: bundleHarPath(bundleDir),
      content: "attach",
      mode: "full",
    },
  });
  const capture = await attachCapture(context, {
    bundleDir,
    caseId: "FID-ALL",
    runId: "run-fid-all",
    bypassCSP: true,
  });

  const page = await context.newPage();
  await page.goto(`${mainOrigin}/`);
  await page.waitForFunction(async () => {
    await document.fonts.ready;
    const remote = document.getElementById("remote-img");
    return remote instanceof HTMLImageElement && remote.complete && remote.naturalWidth === 40;
  });
  const liveFonts: unknown = await page.evaluate(async () => {
    const fn: unknown = Reflect.get(window, "__addDynamicAssets");
    if (typeof fn !== "function") return [];
    const result: unknown = await Promise.resolve(fn());
    return result;
  });
  assert.ok(Array.isArray(liveFonts) && liveFonts.length >= 3);
  await page.waitForFunction(() => {
    const blobImg = document.getElementById("blob-img");
    return blobImg instanceof HTMLImageElement && blobImg.complete && blobImg.naturalWidth === 40;
  });
  await page.waitForTimeout(150);

  await capture.stop();
  await context.close();

  // Close both capture servers before any verification or offline rendering.
  await Promise.all([
    new Promise<void>((resolve) => mainServer.close(() => resolve())),
    new Promise<void>((resolve) => remoteServer.close(() => resolve())),
  ]);
  mainClosed = true;
  remoteClosed = true;

  const meta = await readBundleMeta(bundleDir);
  assert.equal(meta.bypassCSP, true);
  assert.equal(meta.status, "recorded");

  const har = await readBundleHar(bundleDir);
  assert.ok(har);
  assert.ok(har.archive.log.entries.some((e) => e.request.url === `${remoteOrigin}/remote.png`));
  assert.ok(har.archive.log.entries.some((e) => e.request.url === `${mainOrigin}/bg.png`));
  assert.ok(
    har.archive.log.entries.some((e) => e.request.url === `${mainOrigin}/assets/fixture-mono.woff2`),
  );

  const blobNames = await fs.readdir(bundleBlobsDir(bundleDir));
  assert.equal(blobNames.length, 2, `expected image + font blobs, got ${blobNames.join(",")}`);
  await readBundleBlobs(bundleDir, blobNames);

  const recording = await readBundleAsRecording(bundleDir);
  const doc = recording.documents[0];
  assert.ok(doc && doc.events.length > 0);
  const fontEvents = doc.events.filter(
    (e) => e.type === 3 && isRecord(e.data) && e.data.source === IncrementalSource.Font,
  );
  assert.ok(fontEvents.length >= 2, `expected >= 2 Font (source 10) events, got ${fontEvents.length}`);

  const firstTs = doc.events[0]?.timestamp ?? 0;
  const lastTs = doc.events.at(-1)?.timestamp ?? firstTs;
  const renderOffsetMs = Math.max(0, lastTs - firstTs);

  // Verify font loading and CSP inside the production render page session with zero network access.
  const prepared = await prepareCaseRender([{ outcome: "recorded", source: bundleDir }]);
  const session = await openRenderSession(browser, prepared);
  try {
    assert.ok(session.responseCsp?.includes("font-src * data:"));
    await session.loadDocument(`0:${meta.case}:0`);
    const { settleRes } = await session.seekAndSettle(renderOffsetMs);
    assert.equal(settleRes.settled, true, settleRes.reason);
    await session.awaitPaint();

    assert.deepEqual(session.assetMisses, []);

    const replayFrame = session.page.frames().find((f) => f !== session.page.mainFrame());
    assert.ok(replayFrame, "expected rrweb replay iframe");
    const replayFonts = await replayFrame.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].map((f) => ({ family: f.family, status: f.status }));
    });
    const loadedFamilies = new Set(
      replayFonts.filter((f) => f.status === "loaded").map((f) => f.family.replace(/^"|"$/g, "")),
    );
    assert.equal(loadedFamilies.has("CorpusCss"), true, JSON.stringify(replayFonts));
    assert.equal(loadedFamilies.has("DynHarFont"), true, JSON.stringify(replayFonts));
    assert.equal(loadedFamilies.has("DynBlobFont"), true, JSON.stringify(replayFonts));
  } finally {
    await session.close();
  }

  // Also verify via runFrames and check every rendered band pixel color and font ink.
  const framesOut = await runFrames({
    casePath: bundleDir,
    offsets: [renderOffsetMs],
    browser,
  });
  assert.equal(framesOut.exitCode, 0, framesOut.text);
  assert.deepEqual(framesOut.assetMisses, []);
  const framePath = framesOut.frames[0]?.path;
  assert.ok(framePath);
  const png = PNG.sync.read(await fs.readFile(framePath));

  // y=20 -> remote.png crimson (210, 20, 60)
  const remoteIdx = (20 * png.width + 20) * 4;
  assert.ok((png.data[remoteIdx] ?? 0) > 180);
  assert.ok((png.data[remoteIdx + 1] ?? 255) < 50);
  assert.ok((png.data[remoteIdx + 2] ?? 255) < 90);

  // y=60 -> bg.png teal (20, 170, 160)
  const bgIdx = (60 * png.width + 20) * 4;
  assert.ok((png.data[bgIdx] ?? 255) < 50);
  assert.ok((png.data[bgIdx + 1] ?? 0) > 140);
  assert.ok((png.data[bgIdx + 2] ?? 0) > 130);

  // y=100 -> blob-img amber (230, 160, 10)
  const blobIdx = (100 * png.width + 20) * 4;
  assert.ok((png.data[blobIdx] ?? 0) > 190);
  assert.ok((png.data[blobIdx + 1] ?? 0) > 130);
  assert.ok((png.data[blobIdx + 2] ?? 255) < 40);

  // Check dark glyph ink rendered in all three font sample rows (y=120..228).
  for (const rowTop of [120, 156, 192]) {
    let darkPixels = 0;
    for (let y = rowTop; y < rowTop + 36; y++) {
      for (let x = 0; x < 180; x++) {
        const idx = (y * png.width + x) * 4;
        if ((png.data[idx] ?? 255) < 120 && (png.data[idx + 1] ?? 255) < 120) {
          darkPixels++;
        }
      }
    }
    assert.ok(darkPixels > 20, `expected rendered font glyphs in band y=${rowTop}`);
  }
}, 60_000);

test("render CSP font-src * data: allows data: fonts while sealed route counts unrecorded font URLs in assetMisses", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-font-csp-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, "case");
  const woff2Base64 = (await fs.readFile(fontFixturePath)).toString("base64");

  await writeBundleFromRecording(
    {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      source: "automated",
      caseId: "FONT-CSP",
      documents: [
        snapshotDocument(
          1000,
          [
            {
              type: 2,
              tagName: "p",
              attributes: { style: 'font-family: "DataFont", serif; font-size: 24px' },
              id: 6,
              childNodes: [{ type: 3, textContent: "Data Font Text", id: 7 }],
            },
            {
              type: 2,
              tagName: "p",
              attributes: { style: 'font-family: "MissingFont", serif; font-size: 24px' },
              id: 8,
              childNodes: [{ type: 3, textContent: "Missing Font Text", id: 9 }],
            },
          ],
          {
            documentId: "50000000-0000-4000-8000-000000000001",
            width: 320,
            height: 120,
            extraEvents: [
              {
                type: 3,
                timestamp: 1020,
                data: {
                  source: IncrementalSource.Font,
                  family: "DataFont",
                  buffer: false,
                  fontSource: `url("data:font/woff2;base64,${woff2Base64}")`,
                },
              },
              {
                type: 3,
                timestamp: 1030,
                data: {
                  source: IncrementalSource.Font,
                  family: "MissingFont",
                  buffer: false,
                  fontSource: 'url("http://127.0.0.1:9/unrecorded-font.woff2")',
                },
              },
              { type: 5, timestamp: 1040, data: { tag: "ui-verify", payload: { kind: "end" } } },
            ],
          },
        ),
      ],
    },
    bundleDir,
    { caseId: "FONT-CSP" },
  );

  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  const prepared = await prepareCaseRender([{ outcome: "recorded", source: bundleDir }]);
  const session = await openRenderSession(browser, prepared);
  try {
    await session.loadDocument("0:FONT-CSP:0");
    await session.seekAndSettle(40);
    await session.awaitPaint();
    assert.deepEqual(session.assetMisses, ["http://127.0.0.1:9/unrecorded-font.woff2"]);

    const replayFrame = session.page.frames().find((f) => f !== session.page.mainFrame());
    assert.ok(replayFrame);
    const statuses = await replayFrame.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].map((f) => ({ family: f.family, status: f.status }));
    });
    assert.equal(
      statuses.some((f) => f.family.replace(/^"|"$/g, "") === "DataFont" && f.status === "loaded"),
      true,
      JSON.stringify(statuses),
    );
  } finally {
    await session.close();
  }
}, 60_000);

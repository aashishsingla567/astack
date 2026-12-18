import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { launchChromium } from "../../src/project.ts";
import { planDocumentFrames, summarizeDocumentTimeline } from "../../src/render/frames.ts";
import { openRenderSession, prepareCaseRender, type RenderSession } from "../../src/render/session.ts";
import type { Recording, RrwebEvent } from "../../src/schemas.ts";

const SEEK_BUDGET_MS = 5;
const FPS = 30;
const DURATION_SECONDS = 600;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface FrameTimingSample {
  seekMs: number;
  settleMs: number;
  sessionMs: number;
  touched: number;
}

interface TimingSummary {
  count: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

function summarizeMs(values: readonly number[]): TimingSummary {
  assert.ok(values.length > 0, "expected at least one timing sample");
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  const max = sorted.at(-1) ?? 0;
  return {
    count: sorted.length,
    medianMs: Number(median.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    maxMs: Number(max.toFixed(3)),
  };
}

function solidCanvasDataUrl(width: number, height: number, red: number): string {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = red & 0xff;
    png.data[i + 1] = 0x50;
    png.data[i + 2] = 0xa0;
    png.data[i + 3] = 0xff;
  }
  return `data:image/png;base64,${PNG.sync.write(png).toString("base64")}`;
}

function buildTenMinuteRecording(): Recording {
  const start = 1_000_000;
  const initialCanvasUrl = solidCanvasDataUrl(300, 150, 16);
  const events: RrwebEvent[] = [
    { type: 4, timestamp: start, data: { href: "http://fixture.test/", width: 1280, height: 800 } },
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
                  attributes: { style: "height:2400px" },
                  childNodes: [
                    {
                      type: 2,
                      id: 6,
                      tagName: "div",
                      attributes: { id: "status" },
                      childNodes: [{ type: 3, id: 7, textContent: "ready" }],
                    },
                    {
                      type: 2,
                      id: 8,
                      tagName: "input",
                      attributes: { id: "field", type: "text" },
                      childNodes: [],
                    },
                    {
                      type: 2,
                      id: 9,
                      tagName: "canvas",
                      attributes: {
                        id: "chart",
                        width: "300",
                        height: "150",
                        rr_dataURL: initialCanvasUrl,
                      },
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
  ];

  // Realistic 10 events/s: 5 DOM mutations/s, 2 inputs/s, 2 scrolls/s, 1 2D canvas update/s.
  for (let sec = 0; sec < DURATION_SECONDS; sec++) {
    const base = start + 100 + sec * 1000;
    for (let m = 0; m < 5; m++) {
      events.push({
        type: 3,
        timestamp: base + m * 200,
        data: {
          source: 0,
          texts: [{ id: 7, value: `sec-${sec}-mut-${m}` }],
          attributes: [],
          removes: [],
          adds: [],
        },
      });
    }
    for (let k = 0; k < 2; k++) {
      events.push({
        type: 3,
        timestamp: base + 120 + k * 500,
        data: { source: 5, id: 8, text: `val-${sec}-${k}`, isChecked: false },
      });
    }
    for (let sc = 0; sc < 2; sc++) {
      events.push({
        type: 3,
        timestamp: base + 160 + sc * 500,
        data: { source: 3, id: 1, x: 0, y: (sec * 12 + sc * 6) % 1200 },
      });
    }
    events.push({
      type: 3,
      timestamp: base + 500,
      data: {
        source: 9,
        id: 9,
        type: 0,
        commands: [
          { property: "fillStyle", args: [`rgb(${sec % 255}, 120, 200)`], setter: true },
          { property: "fillRect", args: [0, 0, 300, 150] },
        ],
      },
    });
  }

  events.sort((a, b) => a.timestamp - b.timestamp);
  events.push({
    type: 5,
    timestamp: start + DURATION_SECONDS * 1000 + 200,
    data: { tag: "ui-verify", payload: { kind: "end" } },
  });

  return {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-cost-10min",
    caseId: "CASE-COST-10MIN",
    source: "automated",
    documents: [{ documentId: "doc-10min", url: "http://fixture.test/", events }],
  };
}

function buildCanvasHeavyRecording(canvasCount: number, seconds: number): Recording {
  const start = 1_000_000;
  const width = 240;
  const height = 150;
  const canvases = Array.from({ length: canvasCount }, (_, idx) => ({
    type: 2,
    id: 10 + idx,
    tagName: "canvas",
    attributes: {
      id: `canvas-${idx}`,
      width: String(width),
      height: String(height),
      rr_dataURL: solidCanvasDataUrl(width, height, idx * 32),
    },
    childNodes: [],
  }));

  const events: RrwebEvent[] = [
    { type: 4, timestamp: start, data: { href: "http://fixture.test/", width: 1280, height: 800 } },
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
                  childNodes: canvases,
                },
              ],
            },
          ],
        },
        initialOffset: { left: 0, top: 0 },
      },
    },
  ];

  const totalFrames = seconds * FPS;
  for (let frame = 0; frame < totalFrames; frame++) {
    const ts = start + 100 + Math.round((frame * 1000) / FPS);
    for (let idx = 0; idx < canvasCount; idx++) {
      events.push({
        type: 3,
        timestamp: ts,
        data: {
          source: 9,
          id: 10 + idx,
          type: 0,
          commands: [
            { property: "fillStyle", args: [`rgb(${(frame + idx * 40) % 255}, 120, 200)`], setter: true },
            { property: "fillRect", args: [0, 0, width, height] },
          ],
        },
      });
    }
  }
  events.push({
    type: 5,
    timestamp: start + 200 + seconds * 1000,
    data: { tag: "ui-verify", payload: { kind: "end" } },
  });

  return {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-cost-canvas",
    caseId: "CASE-COST-CANVAS",
    source: "automated",
    documents: [{ documentId: "doc-canvas-heavy", url: "http://fixture.test/", events }],
  };
}

async function instrumentSession(session: RenderSession) {
  const handle = await session.page.evaluateHandle(() => {
    const api = window.uiVerifyRender;
    if (!api) throw new Error("Render page API missing");
    const origSeek = api.seek.bind(api);
    const origSettle = api.settle.bind(api);
    let enabled = false;
    let lastSeekMs = 0;
    let lastTouched = 0;
    const records: Array<{ seekMs: number; settleMs: number; touched: number }> = [];

    api.seek = (offsetMs: number) => {
      const t0 = performance.now();
      const res = origSeek(offsetMs);
      lastSeekMs = performance.now() - t0;
      lastTouched = res.touchedCanvases.length;
      return res;
    };
    api.settle = async (touchedCanvasIds: number[], timeoutMs?: number) => {
      const t0 = performance.now();
      const res = await origSettle(touchedCanvasIds, timeoutMs);
      const settleMs = performance.now() - t0;
      if (enabled) {
        records.push({ seekMs: lastSeekMs, settleMs, touched: lastTouched });
      }
      return res;
    };
    return {
      setEnabled(next: boolean) {
        enabled = next;
      },
      drain() {
        return records.splice(0, records.length);
      },
    };
  });

  const measureOffset = async (offsetMs: number): Promise<FrameTimingSample> => {
    await handle.evaluate((ctrl) => ctrl.setEnabled(true));
    const t0 = performance.now();
    const { settleRes } = await session.seekAndSettle(offsetMs);
    const sessionMs = performance.now() - t0;
    assert.equal(settleRes.settled, true, `frame at ${offsetMs}ms failed settle: ${settleRes.reason}`);
    const drained = await handle.evaluate((ctrl) => ctrl.drain());
    assert.equal(drained.length, 1, `expected one instrumented sample at ${offsetMs}ms`);
    const entry = drained[0];
    assert.ok(entry);
    return { ...entry, sessionMs };
  };

  return {
    measureOffset,
    warmupOffset: async (offsetMs: number) => {
      await handle.evaluate((ctrl) => ctrl.setEnabled(false));
      const { settleRes } = await session.seekAndSettle(offsetMs);
      assert.equal(settleRes.settled, true, `warmup at ${offsetMs}ms failed settle: ${settleRes.reason}`);
    },
    dispose: () => handle.dispose(),
  };
}

test("10-minute synthetic recording stays within the 5ms per-frame seek bookkeeping budget", async () => {
  const rec = buildTenMinuteRecording();
  const doc = rec.documents[0];
  assert.ok(doc);
  const summary = summarizeDocumentTimeline(0, doc.events);
  const plan = planDocumentFrames(summary, { fps: FPS, timing: "real" });

  // Sample 10 windows of 30 consecutive 30fps frames (300 frames total across 10 minutes).
  const windows: Array<{ warmupMs: number; frameOffsets: number[] }> = [];
  for (let minute = 0; minute < 10; minute++) {
    const startIdx = plan.frames.findIndex((f) => f.replayMs >= minute * 60_000 + 1000);
    assert.ok(startIdx > 0 && startIdx + 30 <= plan.frames.length);
    const warmupFrame = plan.frames[startIdx - 1];
    assert.ok(warmupFrame);
    windows.push({
      warmupMs: warmupFrame.replayMs,
      frameOffsets: plan.frames.slice(startIdx, startIdx + 30).map((f) => f.replayMs),
    });
  }

  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  const prepared = await prepareCaseRender([{ caseId: "COST-10MIN", outcome: "recorded", source: rec }]);
  const session = await openRenderSession(browser, prepared);
  cleanups.push(() => session.close());

  const meta = await session.loadDocument("0:COST-10MIN:0");
  assert.equal(meta.hasSnapshot, true);
  const probe = await instrumentSession(session);
  cleanups.push(() => probe.dispose());

  const samples: FrameTimingSample[] = [];
  for (const win of windows) {
    await probe.warmupOffset(win.warmupMs);
    for (const offsetMs of win.frameOffsets) {
      samples.push(await probe.measureOffset(offsetMs));
    }
  }

  const seek = summarizeMs(samples.map((s) => s.seekMs));
  const settle = summarizeMs(samples.map((s) => s.settleMs));
  const sessionTotal = summarizeMs(samples.map((s) => s.sessionMs));
  console.log(
    `render-cost 10min: events=${doc.events.length} plannedFrames=${plan.frames.length} sampledFrames=${samples.length} ` +
      `seekMedianMs=${seek.medianMs} seekP95Ms=${seek.p95Ms} seekMaxMs=${seek.maxMs} ` +
      `settleMedianMs=${settle.medianMs} settleP95Ms=${settle.p95Ms} ` +
      `sessionMedianMs=${sessionTotal.medianMs} sessionP95Ms=${sessionTotal.p95Ms}`,
  );

  assert.ok(
    seek.medianMs <= SEEK_BUDGET_MS,
    `10min seek median ${seek.medianMs}ms exceeded ${SEEK_BUDGET_MS}ms budget`,
  );
  assert.ok(
    seek.p95Ms <= SEEK_BUDGET_MS,
    `10min seek p95 ${seek.p95Ms}ms exceeded ${SEEK_BUDGET_MS}ms budget`,
  );
}, 60_000);

test("canvas-heavy page measures per-frame seek and multi-canvas settle hash cost", async () => {
  const canvasCount = 6;
  const rec = buildCanvasHeavyRecording(canvasCount, 3);
  const doc = rec.documents[0];
  assert.ok(doc);
  const summary = summarizeDocumentTimeline(0, doc.events);
  const plan = planDocumentFrames(summary, { fps: FPS, timing: "real", endHoldMs: 0 });
  const activeFrames = plan.frames.filter((f) => f.replayMs >= 100).slice(0, 90);
  assert.equal(activeFrames.length, 90);

  const browser = await launchChromium();
  cleanups.push(() => browser.close());
  const prepared = await prepareCaseRender([{ caseId: "COST-CANVAS", outcome: "recorded", source: rec }]);
  const session = await openRenderSession(browser, prepared);
  cleanups.push(() => session.close());

  const meta = await session.loadDocument("0:COST-CANVAS:0");
  assert.equal(meta.hasSnapshot, true);
  const probe = await instrumentSession(session);
  cleanups.push(() => probe.dispose());

  const warmupFrame = activeFrames[0];
  assert.ok(warmupFrame);
  await probe.warmupOffset(warmupFrame.replayMs);

  const samples: FrameTimingSample[] = [];
  for (const frame of activeFrames.slice(1)) {
    const sample = await probe.measureOffset(frame.replayMs);
    assert.equal(sample.touched, canvasCount, "expected every canvas to count as touched on every frame");
    samples.push(sample);
  }

  const seek = summarizeMs(samples.map((s) => s.seekMs));
  const settle = summarizeMs(samples.map((s) => s.settleMs));
  const sessionTotal = summarizeMs(samples.map((s) => s.sessionMs));
  console.log(
    `render-cost canvas-heavy: canvases=${canvasCount} plannedFrames=${plan.frames.length} sampledFrames=${samples.length} ` +
      `seekMedianMs=${seek.medianMs} seekP95Ms=${seek.p95Ms} seekMaxMs=${seek.maxMs} ` +
      `settleMedianMs=${settle.medianMs} settleP95Ms=${settle.p95Ms} ` +
      `sessionMedianMs=${sessionTotal.medianMs} sessionP95Ms=${sessionTotal.p95Ms}`,
  );

  assert.ok(
    seek.medianMs <= SEEK_BUDGET_MS,
    `canvas-heavy seek median ${seek.medianMs}ms exceeded ${SEEK_BUDGET_MS}ms budget`,
  );
  assert.ok(
    seek.p95Ms <= SEEK_BUDGET_MS,
    `canvas-heavy seek p95 ${seek.p95Ms}ms exceeded ${SEEK_BUDGET_MS}ms budget`,
  );
}, 60_000);

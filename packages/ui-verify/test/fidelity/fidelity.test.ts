import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { command, readJSON, writeJSON } from "../../src/core.ts";
import { launchChromium } from "../../src/render-video.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { dictionary, literal, object, parse, string, union, type Infer } from "../../src/schema.ts";
import { isRecord, type RrwebEvent } from "../../src/types.ts";
import { corpus, type CellClass, type CellSpec, type PageSpec } from "../../examples/deviations/corpus.ts";
import { startCorpusServers } from "../../examples/deviations/server.ts";
import { capturePage, probePayloadSchema, probeTag, type Capture, type ProbePayload } from "./capture.ts";
import { crop, decodePng, diffRatio, lagWindowMs, maxCandidates, passRatio, upscale, type Image } from "./compare.ts";
import { openRenderer, productionRenderOptions, type Renderer } from "./render.ts";

const packageRoot = path.resolve(import.meta.dir, "../..");
const corpusDir = path.join(packageRoot, "examples/deviations");
const thresholdsFile = path.join(corpusDir, "thresholds.json");
const outDir = path.join(packageRoot, ".ui-verify/fidelity");
const dprs = [1, 2] as const;
type DprKey = "dpr1" | "dpr2";
const dprKey = (dpr: number): DprKey => (dpr === 2 ? "dpr2" : "dpr1");

const expectationSchema = union(
  object({ verdict: literal("pass") }),
  object({ verdict: literal("known-gap"), reason: string }),
);
const thresholdsSchema = object({
  version: literal(1),
  cells: dictionary(
    object({
      class: literal("static", "temporal", "data"),
      dpr1: expectationSchema,
      dpr2: expectationSchema,
    }),
  ),
});
type Expectation = Infer<typeof expectationSchema>;
type Thresholds = Infer<typeof thresholdsSchema>;

type Verdict = "pass" | "fail";
interface Row {
  page: string;
  dpr: number;
  probe: string;
  cell: string;
  class: CellClass;
  ratio: number | null;
  lagMs: number | null;
  verdict: Verdict;
  reason: string;
}
interface Control {
  name: string;
  page: string;
  dpr: number;
  verdict: Verdict;
  detail: string;
}

interface ProbeEvent {
  documentIndex: number;
  timestamp: number;
  payload: ProbePayload;
}

function probeEvents(capture: Capture): Map<string, ProbeEvent> {
  const found = new Map<string, ProbeEvent>();
  for (const [documentIndex, doc] of capture.recording.documents.entries()) {
    for (const event of doc.events) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== probeTag) continue;
      const payload = parse(probePayloadSchema, event.data.payload, "probe marker");
      found.set(payload.id, { documentIndex, timestamp: event.timestamp, payload });
    }
  }
  return found;
}

const percent = (ratio: number) => `${(ratio * 100).toFixed(2)}%`;

function cellSpec(page: PageSpec, name: string): CellSpec {
  const cell = page.cells.find((c) => c.name === name);
  if (!cell) throw new Error(`${page.name}: cell ${name} is on the page but not in corpus.ts`);
  return cell;
}

async function generateVideo(dir: string): Promise<void> {
  const file = path.join(dir, "clip.webm");
  await fs.mkdir(dir, { recursive: true });
  const result = await command([
    "ffmpeg", "-nostdin", "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30", "-t", "8",
    "-c:v", "libvpx-vp9", "-b:v", "300k", "-deadline", "realtime", "-cpu-used", "8",
    file,
  ]);
  if (result.code !== 0) throw new Error(`ffmpeg could not create the VP9 clip: ${result.stderr}`);
}

/** Renders and compares every probe of one capture. Origin servers are already stopped. */
async function judge(
  browser: Awaited<ReturnType<typeof launchChromium>>,
  capture: Capture,
  rows: Row[],
  controls: Control[],
  { negativeControl }: { negativeControl: boolean },
): Promise<void> {
  const { spec, dpr, recording } = capture;
  const dir = path.join(outDir, `${spec.name}-dpr${dpr}`);
  await fs.mkdir(dir, { recursive: true });
  const probes = probeEvents(capture);
  const renderers = new Map<number, Renderer>();
  const row = (probe: string, cell: CellSpec, fields: Pick<Row, "ratio" | "lagMs" | "verdict" | "reason">) =>
    rows.push({ page: spec.name, dpr, probe, cell: cell.name, class: cell.class, ...fields });

  // Control: probe markers must move forward with wall time.
  let previous: { timestamp: number; wall: number } | null = null;
  for (const shot of capture.shots) {
    const event = probes.get(shot.id);
    if (!event) continue;
    if (previous) {
      const recorded = event.timestamp - previous.timestamp;
      const wall = shot.wallTime - previous.wall;
      const ok = recorded > 0 && Math.abs(recorded - wall) <= 250;
      controls.push({
        name: "probe-timestamps-track-wall-time",
        page: spec.name,
        dpr,
        verdict: ok ? "pass" : "fail",
        detail: `${shot.id}: recorded +${recorded} ms, wall +${wall} ms`,
      });
    }
    previous = { timestamp: event.timestamp, wall: shot.wallTime };
  }
  for (const shot of capture.shots) {
    // Control: a cell the real page could not render would compare blank against blank.
    const broken = shot.payload.cells.filter((c) => c.error !== null);
    controls.push({
      name: "real-page-cells-rendered",
      page: spec.name,
      dpr,
      verdict: broken.length ? "fail" : "pass",
      detail: `${shot.id}: ${broken.map((c) => `${c.name}: ${c.error}`).join("; ") || "all cells rendered"}`,
    });
    controls.push({
      name: "frozen-page-screenshots-identical",
      page: spec.name,
      dpr,
      verdict: shot.frozenIdentical ? "pass" : "fail",
      detail: shot.id,
    });
  }

  try {
    for (const shot of capture.shots) {
      const real = decodePng(shot.png);
      await fs.writeFile(path.join(dir, `${shot.id}-real.png`), shot.png);
      const event = probes.get(shot.id);
      const doc = event ? recording.documents[event.documentIndex] : undefined;
      if (!event || !doc) {
        for (const rect of shot.payload.cells) {
          row(shot.id, cellSpec(spec, rect.name), {
            ratio: null,
            lagMs: null,
            verdict: "fail",
            reason: `probe marker missing from the recording (recording truncated: ${Boolean(recording.truncated)})`,
          });
        }
        continue;
      }
      if (!doc.events.some((e) => e.type === EventType.FullSnapshot)) {
        for (const rect of shot.payload.cells) {
          row(shot.id, cellSpec(spec, rect.name), {
            ratio: null, lagMs: null, verdict: "fail", reason: "document has no full snapshot",
          });
        }
        continue;
      }
      const renderer =
        renderers.get(event.documentIndex) ??
        (await openRenderer({ browser, events: doc.events, recordedDpr: event.payload.dpr }));
      renderers.set(event.documentIndex, renderer);
      const scale = dpr / renderer.dpr;
      const renderedPng = await renderer.shotAt(event.timestamp);
      await fs.writeFile(path.join(dir, `${shot.id}-replay.png`), renderedPng);
      const frames: Array<{ lagMs: number; image: Image }> = [{ lagMs: 0, image: decodePng(renderedPng) }];
      const candidates = (): number[] =>
        [...new Set(
          doc.events
            .map((e: RrwebEvent) => e.timestamp)
            .filter((t) => t < event.timestamp && t >= event.timestamp - lagWindowMs),
        )]
          .sort((a, b) => b - a)
          .slice(0, maxCandidates);
      let windowRendered = false;

      const measure = (rect: ProbePayload["cells"][number], image: Image): number | null => {
        const realCell = crop(real, rect, dpr);
        const replayCell = crop(image, rect, renderer.dpr);
        if (!realCell || !replayCell) return null;
        return diffRatio(realCell, upscale(replayCell, scale));
      };

      for (const rect of shot.payload.cells) {
        const cell = cellSpec(spec, rect.name);
        const limit = passRatio[cell.class];
        // Static and data cells use the frame at the probe offset; temporal cells the best in the lag window.
        const bestOf = (pool: typeof frames) => {
          let found: { ratio: number; lagMs: number } | null = null;
          for (const frame of pool) {
            const ratio = measure(rect, frame.image);
            if (ratio !== null && (!found || ratio < found.ratio)) found = { ratio, lagMs: frame.lagMs };
          }
          return found;
        };
        const temporal = cell.class === "temporal";
        let best = bestOf(temporal ? frames : frames.slice(0, 1));
        if (temporal && (!best || best.ratio > limit) && !windowRendered) {
          windowRendered = true;
          for (const timestamp of candidates()) {
            frames.push({ lagMs: event.timestamp - timestamp, image: decodePng(await renderer.shotAt(timestamp)) });
          }
          best = bestOf(frames);
        }
        if (!best) {
          row(shot.id, cell, { ratio: null, lagMs: null, verdict: "fail", reason: "cell lies outside the replay frame" });
          continue;
        }
        const pass = best.ratio <= limit;
        const scaleNote = scale === 1 ? "" : `; replay rendered at DPR ${renderer.dpr} and scaled x${scale}`;
        row(shot.id, cell, {
          ratio: Number(best.ratio.toFixed(5)),
          lagMs: cell.class === "temporal" ? best.lagMs : null,
          verdict: pass ? "pass" : "fail",
          reason: pass ? "" : `diff ${percent(best.ratio)} > ${percent(limit)}${scaleNote}`,
        });
      }

      if (negativeControl && shot === capture.shots[0]) {
        // Control: hiding a cell that otherwise matches must make the comparison fail.
        const target = shot.payload.cells.find((c) => c.name === "static");
        if (!target) throw new Error("negative control needs the static cell");
        // A separate renderer, so the injected style cannot leak into later probes.
        const scratch = await openRenderer({ browser, events: doc.events, recordedDpr: event.payload.dpr });
        let hidden: Image;
        try {
          await scratch.shotAt(event.timestamp);
          hidden = decodePng(await scratch.shotWithHiddenCell("static"));
        } finally {
          await scratch.close();
        }
        const ratio = measure(target, hidden);
        // It only proves something if the same cell matched before it was hidden.
        const baseline = rows.find(
          (r) => r.page === spec.name && r.dpr === dpr && r.probe === shot.id && r.cell === "static",
        );
        const caught = baseline?.verdict === "pass" && (ratio === null || ratio > passRatio.static);
        controls.push({
          name: "negative-control-hidden-cell-fails",
          page: spec.name,
          dpr,
          verdict: caught ? "pass" : "fail",
          detail: `static cell visible: ${baseline?.verdict ?? "no row"} (diff ${baseline?.ratio ?? "n/a"}); hidden in the replay: diff ${ratio === null ? "n/a" : percent(ratio)}`,
        });
      }
    }
  } finally {
    for (const renderer of renderers.values()) await renderer.close();
  }

  // Data cells: the typed or private values must also be in the recorded events.
  const stream = JSON.stringify(recording);
  for (const cell of spec.cells) {
    if (!cell.values) continue;
    const missing = cell.values.filter((value) => !stream.includes(value));
    row("stream", cell, {
      ratio: null,
      lagMs: null,
      verdict: missing.length ? "fail" : "pass",
      reason: missing.length ? `event stream lacks ${missing.map((v) => JSON.stringify(v)).join(", ")}` : "",
    });
  }
}

interface Observed {
  class: CellClass;
  verdict: Verdict;
  reason: string;
}

/** One verdict per cell and DPR: every row must pass. */
function summarize(rows: Row[]): Map<string, Map<DprKey, Observed>> {
  const cells = new Map<string, Map<DprKey, Observed>>();
  for (const page of corpus) {
    for (const cell of page.cells) {
      const perDpr = new Map<DprKey, Observed>();
      for (const dpr of dprs) {
        const mine = rows.filter((r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr);
        const failed = mine.filter((r) => r.verdict === "fail");
        const reason = !mine.length
          ? "no probe saw the cell"
          : failed.length
            ? `${failed.length}/${mine.length} probes fail; ${failed[0]?.probe}: ${failed[0]?.reason}`
            : "";
        perDpr.set(dprKey(dpr), { class: cell.class, verdict: mine.length && !failed.length ? "pass" : "fail", reason });
      }
      cells.set(`${page.name}/${cell.name}`, perDpr);
    }
  }
  return cells;
}

function toExpectation(observed: Observed): Expectation {
  return observed.verdict === "pass" ? { verdict: "pass" } : { verdict: "known-gap", reason: observed.reason };
}

test("replay fidelity gate", async () => {
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });
  const mediaDir = path.join(outDir, "media");
  await generateVideo(mediaDir);
  const browser = await launchChromium(packageRoot);
  const rows: Row[] = [];
  const controls: Control[] = [];
  try {
    for (const spec of corpus) {
      for (const dpr of dprs) {
        const servers = await startCorpusServers({ mediaDir });
        let capture: Capture;
        try {
          capture = await capturePage({ browser, spec, origin: servers.local, dpr });
        } finally {
          // Rendering happens with both origins gone, so nothing can load from them.
          await servers.stop();
        }
        await judge(browser, capture, rows, controls, {
          negativeControl: spec === corpus[0] && dpr === 1,
        });
      }
    }
  } finally {
    await browser.close();
  }

  const observed = summarize(rows);
  await writeJSON(path.join(outDir, "fidelity-report.json"), {
    renderOptions: productionRenderOptions,
    passRatio,
    lagWindowMs,
    controls,
    cells: Object.fromEntries(
      [...observed].map(([key, perDpr]) => [key, Object.fromEntries(perDpr)]),
    ),
    rows,
  });

  const failures: string[] = [];
  for (const control of controls) {
    if (control.verdict === "fail") failures.push(`control ${control.name} failed on ${control.page} DPR ${control.dpr}: ${control.detail}`);
  }
  if (!controls.some((c) => c.name === "negative-control-hidden-cell-fails")) {
    failures.push("negative control did not run");
  }

  if (process.env.FIDELITY_UPDATE === "1") {
    const next: Thresholds = { version: 1, cells: {} };
    for (const [key, perDpr] of observed) {
      const dpr1 = perDpr.get("dpr1");
      const dpr2 = perDpr.get("dpr2");
      if (!dpr1 || !dpr2) throw new Error(`${key}: missing DPR result`);
      next.cells[key] = { class: dpr1.class, dpr1: toExpectation(dpr1), dpr2: toExpectation(dpr2) };
    }
    await writeJSON(thresholdsFile, next);
  } else {
    const thresholds = parse(thresholdsSchema, await readJSON(thresholdsFile), "thresholds.json");
    for (const key of Object.keys(thresholds.cells)) {
      if (!observed.has(key)) failures.push(`${key}: in thresholds.json but not in the corpus`);
    }
    for (const [key, perDpr] of observed) {
      const expected = thresholds.cells[key];
      if (!expected) {
        failures.push(`${key}: missing from thresholds.json`);
        continue;
      }
      for (const [dpr, result] of perDpr) {
        if (expected.class !== result.class) failures.push(`${key}: class ${result.class}, thresholds say ${expected.class}`);
        const want = expected[dpr];
        if (want.verdict === "pass" && result.verdict === "fail") {
          failures.push(`${key} ${dpr}: regressed: ${result.reason}`);
        }
        if (want.verdict === "known-gap" && result.verdict === "pass") {
          failures.push(`${key} ${dpr}: known gap now passes; record it as pass in thresholds.json`);
        }
      }
    }
  }
  assert.deepEqual(failures, [], `Fidelity gate failed; see ${path.join(outDir, "fidelity-report.json")}`);
}, 30 * 60_000);

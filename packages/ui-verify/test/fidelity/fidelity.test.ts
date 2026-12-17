import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { command, readJSON, writeJSON } from "../../src/core.ts";
import { launchChromium } from "../../src/render-video.ts";
import { replayPlayerHTML } from "../../src/replay-player.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { dictionary, literal, nullable, number, object, parse, string, type Infer } from "../../src/schema.ts";
import { isRecord, type ReplayDocument, type RrwebEvent } from "../../src/types.ts";
import { corpus, type CellClass, type CellSpec, type PageSpec, type StreamCheck } from "../../examples/deviations/corpus.ts";
import { startCorpusServers } from "../../examples/deviations/server.ts";
import { capturePage, probeMarkerSchema, probeTag, type Capture, type CellRect } from "./capture.ts";
import {
  crop,
  decodePng,
  diffRatio,
  downsample,
  lagWindowMs,
  matchSettings,
  maxCandidates,
  passRatio,
  pointerTolerancePx,
  ratchet,
  ratchetBound,
  upscale,
  type Image,
  type MatchMode,
} from "./compare.ts";
import { openRenderer, playerCSP, productionRenderOptions, type Renderer } from "./render.ts";

const packageRoot = path.resolve(import.meta.dir, "../..");
const corpusDir = path.join(packageRoot, "examples/deviations");
const thresholdsFile = path.join(corpusDir, "thresholds.json");
const outDir = path.join(packageRoot, ".ui-verify/fidelity");
const dprs = [1, 2] as const;
type DprKey = "dpr1" | "dpr2";
const dprKey = (dpr: number): DprKey => (dpr === 2 ? "dpr2" : "dpr1");
const updating = process.env.FIDELITY_UPDATE === "1";
const allowRegress = process.env.FIDELITY_ALLOW_REGRESS === "1";

/**
 * What one row measures.
 * - pixels: the verdict comparison, at the replay's DPR.
 * - blur: DPR-2 sharpness, the real page against the replay scaled up. Ratcheted, but it
 *   does not decide the cell verdict.
 * - stream: the rrweb data under the cell carries the cell's values.
 * - cursor: the replay cursor against the real pointer, in CSS pixels.
 */
type Metric = "pixels" | "blur" | "stream" | "cursor";
const rowKind = literal("ok", "diff", "blur", "stream", "cursor", "marker-missing", "no-snapshot", "outside-frame", "n/a");
type RowKind = Infer<typeof rowKind>;

interface Row {
  page: string;
  dpr: number;
  probe: string;
  cell: string;
  class: CellClass;
  metric: Metric;
  /** Diff ratio for pixels and blur, distance in CSS pixels for cursor, null otherwise. */
  value: number | null;
  lagMs: number | null;
  kind: RowKind;
  reason: string;
}
interface Control {
  name: string;
  page: string;
  dpr: number;
  verdict: "pass" | "fail";
  detail: string;
}

const rowBaselineSchema = object({
  kind: literal("ok", "diff", "blur", "stream", "cursor", "marker-missing", "no-snapshot", "outside-frame", "n/a", "unstable"),
  value: nullable(number),
});
const cellBaselineSchema = object({
  verdict: literal("pass", "known-gap", "n/a"),
  reason: string,
  maxLagMs: nullable(number),
  rows: dictionary(rowBaselineSchema),
});
const thresholdsSchema = object({
  version: literal(2),
  cells: dictionary(
    object({
      class: literal("static", "temporal", "data", "pointer"),
      dpr1: cellBaselineSchema,
      dpr2: cellBaselineSchema,
    }),
  ),
});
/** Only the per-DPR verdicts, readable from this and the earlier format, to spot downgrades. */
const verdictsSchema = object({
  cells: dictionary(object({ dpr1: object({ verdict: string }), dpr2: object({ verdict: string }) })),
});
type RowBaseline = Infer<typeof rowBaselineSchema>;
type CellBaseline = Infer<typeof cellBaselineSchema>;
type Thresholds = Infer<typeof thresholdsSchema>;

interface ProbeEvent {
  documentIndex: number;
  timestamp: number;
  dpr: number;
}

function probeEvents(docs: ReplayDocument[]): Map<string, ProbeEvent> {
  const found = new Map<string, ProbeEvent>();
  for (const [documentIndex, doc] of docs.entries()) {
    for (const event of doc.events) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== probeTag) continue;
      const marker = parse(probeMarkerSchema, event.data.payload, "probe marker");
      found.set(marker.id, { documentIndex, timestamp: event.timestamp, dpr: marker.dpr });
    }
  }
  return found;
}

const percent = (ratio: number) => `${(ratio * 100).toFixed(2)}%`;
const rowKey = (row: Pick<Row, "probe" | "metric">) => `${row.probe}/${row.metric}`;
const cellKey = (page: string, cell: string) => `${page}/${cell}`;

function cellSpec(page: PageSpec, name: string): CellSpec {
  const cell = page.cells.find((c) => c.name === name);
  if (!cell) throw new Error(`${page.name}: cell ${name} is on the page but not in corpus.ts`);
  return cell;
}

const applies = (cell: CellSpec, dpr: number) => !cell.dprs || cell.dprs.includes(dpr);
const modeOf = (cell: CellSpec): MatchMode => (cell.class === "data" || cell.text ? "strict" : "loose");
const limitOf = (cell: CellSpec): number => (cell.class === "pointer" ? pointerTolerancePx : passRatio[cell.class]);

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

const mediaSource = 7;
const mediaPlay = 0;
const mediaPause = 1;

/**
 * Removes the play and pause events the probe itself caused, so a replay that later
 * learns to play video cannot match a frozen frame only because the probe paused it.
 */
function withoutProbeMedia(capture: Capture): { docs: ReplayDocument[]; pauses: number; plays: number } {
  let pauses = 0;
  let plays = 0;
  const windows = capture.shots.map((shot) => shot.mediaFreeze).filter((w) => w.videos > 0);
  const docs = capture.recording.documents.map((doc) => ({
    ...doc,
    events: doc.events.filter((event) => {
      if (event.type !== EventType.IncrementalSnapshot || !isRecord(event.data)) return true;
      if (event.data.source !== mediaSource) return true;
      const type = event.data.type;
      if (type !== mediaPlay && type !== mediaPause) return true;
      if (!windows.some((w) => event.timestamp >= w.from && event.timestamp <= w.to)) return true;
      if (type === mediaPause) pauses++;
      else plays++;
      return false;
    }),
  }));
  return { docs, pauses, plays };
}

interface StreamFacts {
  texts: string[];
  inputs: Array<{ text: string | null; isChecked: boolean | null }>;
}

/**
 * Collects rrweb data under one cell: snapshot and added text nodes, text mutations and
 * Input events on the cell's node ids. Custom events, including ui-verify's own markers,
 * are never read.
 */
function streamFacts(events: RrwebEvent[], cellName: string): StreamFacts {
  const ids = new Set<number>();
  const facts: StreamFacts = { texts: [], inputs: [] };
  const collect = (node: unknown, inside: boolean): void => {
    if (!isRecord(node)) return;
    const attributes = node.attributes;
    const mine = inside || (isRecord(attributes) && attributes["data-fid-cell"] === cellName);
    if (mine && typeof node.id === "number") {
      ids.add(node.id);
      if (typeof node.textContent === "string") facts.texts.push(node.textContent);
    }
    if (Array.isArray(node.childNodes)) for (const child of node.childNodes) collect(child, mine);
  };
  for (const event of events) {
    if (!isRecord(event.data)) continue;
    const data = event.data;
    if (event.type === EventType.FullSnapshot) {
      collect(data.node, false);
      continue;
    }
    if (event.type !== EventType.IncrementalSnapshot) continue;
    if (data.source === 0) {
      if (Array.isArray(data.adds)) {
        for (const add of data.adds) {
          if (isRecord(add) && typeof add.parentId === "number" && ids.has(add.parentId)) collect(add.node, true);
        }
      }
      if (Array.isArray(data.texts)) {
        for (const text of data.texts) {
          if (isRecord(text) && typeof text.id === "number" && ids.has(text.id) && typeof text.value === "string") {
            facts.texts.push(text.value);
          }
        }
      }
    } else if (data.source === 5 && typeof data.id === "number" && ids.has(data.id)) {
      facts.inputs.push({
        text: typeof data.text === "string" ? data.text : null,
        isChecked: typeof data.isChecked === "boolean" ? data.isChecked : null,
      });
    }
  }
  return facts;
}

function streamHolds(facts: StreamFacts, check: StreamCheck): boolean {
  switch (check.kind) {
    case "text":
      return (
        facts.texts.some((t) => t.includes(check.value)) ||
        facts.inputs.some((i) => i.text !== null && i.text.includes(check.value))
      );
    case "input":
      return facts.inputs.some((i) => i.text === check.value);
    case "checked":
      return facts.inputs.some((i) => i.isChecked === true);
    default: {
      const exhaustive: never = check;
      return exhaustive;
    }
  }
}

const describeCheck = (check: StreamCheck) =>
  check.kind === "checked" ? "a checked Input event" : `${check.kind} ${JSON.stringify(check.value)}`;

/** Renders and compares every probe of one capture. Origin servers are already stopped. */
async function judge(
  browser: Awaited<ReturnType<typeof launchChromium>>,
  capture: Capture,
  { rows, controls, dir }: { rows: Row[]; controls: Control[]; dir: string },
): Promise<void> {
  const { spec, dpr, recording } = capture;
  await fs.mkdir(dir, { recursive: true });
  const control = (name: string, ok: boolean, detail: string) =>
    controls.push({ name, page: spec.name, dpr, verdict: ok ? "pass" : "fail", detail });
  const row = (probe: string, cell: CellSpec, fields: Pick<Row, "metric" | "value" | "lagMs" | "kind" | "reason">) =>
    rows.push({ page: spec.name, dpr, probe, cell: cell.name, class: cell.class, ...fields });

  control("capture-clean", capture.problems.length === 0, capture.problems.join("; ") || "no page errors, failed requests or 4xx/5xx");

  const { docs, pauses, plays } = withoutProbeMedia(capture);
  const paused = capture.shots.reduce((sum, shot) => sum + shot.mediaFreeze.videos, 0);
  control(
    "probe-media-events-removed",
    pauses === paused && plays === paused,
    `probe paused ${paused} video(s); removed ${pauses} pause and ${plays} play events before rendering`,
  );
  const probes = probeEvents(docs);

  // Control: probe markers must move forward with wall time.
  let previous: { timestamp: number; wall: number } | null = null;
  for (const shot of capture.shots) {
    const event = probes.get(shot.id);
    if (!event) continue;
    if (previous) {
      const recorded = event.timestamp - previous.timestamp;
      const wall = shot.wallTime - previous.wall;
      control("probe-timestamps-track-wall-time", recorded > 0 && Math.abs(recorded - wall) <= 250, `${shot.id}: recorded +${recorded} ms, wall +${wall} ms`);
    }
    previous = { timestamp: event.timestamp, wall: shot.wallTime };
  }
  const mediaTimes = new Map<string, number>();
  for (const shot of capture.shots) {
    // Control: a cell the real page could not render would compare blank against blank.
    const broken = shot.payload.cells.filter((c) => c.error !== null || c.notReady !== null);
    control(
      "real-page-cells-rendered",
      broken.length === 0,
      `${shot.id}: ${broken.map((c) => `${c.name}: ${c.error ?? c.notReady}`).join("; ") || "all cells rendered and ready"}`,
    );
    control("frozen-page-screenshots-identical", shot.frozenIdentical, shot.id);
    for (const cell of shot.payload.cells) {
      if (cell.mediaTime === null) continue;
      const before = mediaTimes.get(cell.name);
      if (before !== undefined) {
        control("real-video-advances", cell.mediaTime !== before, `${shot.id} ${cell.name}: currentTime ${before} -> ${cell.mediaTime}`);
      }
      mediaTimes.set(cell.name, cell.mediaTime);
    }
  }

  const renderers = new Map<number, Renderer>();
  const scratchAt = async (event: ProbeEvent, doc: ReplayDocument): Promise<Renderer> => {
    const scratch = await openRenderer({ browser, events: doc.events, recordedDpr: event.dpr });
    await scratch.shotAt(event.timestamp);
    return scratch;
  };
  try {
    for (const shot of capture.shots) {
      const real = decodePng(shot.png);
      await fs.writeFile(path.join(dir, `${shot.id}-real.png`), shot.png);
      const event = probes.get(shot.id);
      const doc = event ? docs[event.documentIndex] : undefined;
      const measured = shot.payload.cells.map((rect) => ({ rect, cell: cellSpec(spec, rect.name) }));
      const pointerCell = spec.cells.find((c) => c.class === "pointer");
      const fail = (kind: RowKind, reason: string) => {
        for (const { cell } of measured) {
          if (!applies(cell, dpr)) row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "n/a", reason: "" });
          else row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind, reason });
        }
      };
      if (!event || !doc) {
        fail("marker-missing", `probe marker missing from the recording (recording truncated: ${Boolean(recording.truncated)})`);
        continue;
      }
      if (!doc.events.some((e) => e.type === EventType.FullSnapshot)) {
        fail("no-snapshot", "document has no full snapshot");
        continue;
      }
      const renderer =
        renderers.get(event.documentIndex) ??
        (await openRenderer({ browser, events: doc.events, recordedDpr: event.dpr }));
      renderers.set(event.documentIndex, renderer);
      const scale = dpr / renderer.dpr;
      const renderedPng = await renderer.shotAt(event.timestamp);
      await fs.writeFile(path.join(dir, `${shot.id}-replay.png`), renderedPng);

      if (pointerCell && shot.payload.pointer) {
        const real = shot.payload.pointer;
        const cursor = await renderer.cursor();
        const distance = cursor ? Math.hypot(cursor.x - real.x, cursor.y - real.y) : null;
        const ok = distance !== null && distance <= pointerTolerancePx;
        row(shot.id, pointerCell, {
          metric: "cursor",
          value: distance === null ? null : Number(distance.toFixed(1)),
          lagMs: null,
          kind: ok ? "ok" : "cursor",
          reason: ok
            ? ""
            : cursor
              ? `replay cursor at (${cursor.x}, ${cursor.y}), real pointer at (${real.x}, ${real.y})`
              : `replay drew no cursor; real pointer at (${real.x}, ${real.y})`,
        });
      }

      const probeFrame = decodePng(renderedPng);
      const frames: Array<{ lagMs: number; image: Image }> = [{ lagMs: 0, image: probeFrame }];
      const candidates = (): number[] =>
        [...new Set(
          doc.events
            .map((e: RrwebEvent) => e.timestamp)
            .filter((t) => t < event.timestamp && t >= event.timestamp - lagWindowMs),
        )]
          .sort((a, b) => b - a)
          .slice(0, maxCandidates);
      let windowRendered = false;

      // The verdict compares at the replay's DPR: the real cell is brought down to it.
      const measure = (rect: CellRect, image: Image, mode: MatchMode): number | null => {
        const realCell = crop(real, rect, dpr);
        const replayCell = crop(image, rect, renderer.dpr);
        if (!realCell || !replayCell) return null;
        return diffRatio(downsample(realCell, scale), replayCell, mode);
      };

      for (const { rect, cell } of measured) {
        if (!applies(cell, dpr)) {
          row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "n/a", reason: `only meaningful at DPR ${cell.dprs?.join(", ")}` });
          continue;
        }
        const limit = limitOf(cell);
        const mode = modeOf(cell);
        // Static and data cells use the frame at the probe offset; temporal cells the best in the lag window.
        const bestOf = (pool: typeof frames) => {
          let found: { ratio: number; lagMs: number } | null = null;
          for (const frame of pool) {
            const ratio = measure(rect, frame.image, mode);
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
          row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "outside-frame", reason: "cell lies outside the replay frame" });
          continue;
        }
        const pass = best.ratio <= limit;
        row(shot.id, cell, {
          metric: "pixels",
          value: Number(best.ratio.toFixed(5)),
          lagMs: temporal ? best.lagMs : null,
          kind: pass ? "ok" : "diff",
          reason: pass ? "" : `diff ${percent(best.ratio)} > ${percent(limit)}`,
        });
        if (scale !== 1) {
          // Sharpness: the DPR-2 page against the DPR-1 replay scaled up, at the probe offset.
          const realCell = crop(real, rect, dpr);
          const replayCell = crop(probeFrame, rect, renderer.dpr);
          const blur = realCell && replayCell ? diffRatio(realCell, upscale(replayCell, scale), mode) : null;
          row(shot.id, cell, {
            metric: "blur",
            value: blur === null ? null : Number(blur.toFixed(5)),
            lagMs: null,
            kind: blur === null ? "outside-frame" : blur <= limit ? "ok" : "blur",
            reason: blur === null ? "cell lies outside the replay frame" : blur <= limit ? "" : `DPR ${dpr} vs replay x${scale}: ${percent(blur)}`,
          });
        }
      }

      const cellRect = (name: string): CellRect => {
        const rect = shot.payload.cells.find((c) => c.name === name);
        if (!rect) throw new Error(`control needs the ${name} cell at ${shot.id}`);
        return rect;
      };
      const pixelRow = (name: string) =>
        rows.find((r) => r.page === spec.name && r.dpr === dpr && r.probe === shot.id && r.cell === name && r.metric === "pixels");

      if (spec === corpus[0] && dpr === 1 && shot === capture.shots[0]) {
        // Control: hiding a cell that otherwise matches must make the comparison fail.
        const target = cellRect("static");
        const scratch = await scratchAt(event, doc);
        let hidden: Image;
        try {
          hidden = decodePng(await scratch.shotWithEdits([{ kind: "hide", selector: '[data-fid-cell="static"]' }]));
        } finally {
          await scratch.close();
        }
        const ratio = measure(target, hidden, "loose");
        const baseline = pixelRow("static");
        control(
          "negative-control-hidden-cell-fails",
          baseline?.kind === "ok" && (ratio === null || ratio > passRatio.static),
          `static cell visible: ${baseline?.kind ?? "no row"} (diff ${baseline?.value ?? "n/a"}); hidden in the replay: diff ${ratio === null ? "n/a" : percent(ratio)}`,
        );
      }

      if (spec.name === "data" && dpr === 1 && shot.id === "p5-blurred") {
        // Small-change controls: the replay is given the real values, which must match, and
        // then one small change, which must fail at the data limit.
        const text = { cell: "input-text", selector: '[data-fid-cell="input-text"] input' };
        const select = { cell: "select", selector: '[data-fid-cell="select"] select' };
        const scratch = await scratchAt(event, doc);
        const shots: Record<"right" | "oneChar" | "shift" | "blank", Image> = {
          right: decodePng(await scratch.shotWithEdits([
            { kind: "value", selector: text.selector, value: "Ada Lovelace" },
            { kind: "value", selector: select.selector, value: "Mango" },
          ])),
          oneChar: decodePng(await scratch.shotWithEdits([{ kind: "value", selector: text.selector, value: "Ada Lovelacf" }])),
          shift: decodePng(await scratch.shotWithEdits([
            { kind: "value", selector: text.selector, value: "Ada Lovelace" },
            { kind: "style", selector: text.selector, css: "text-indent:2px" },
          ])),
          blank: decodePng(await scratch.shotWithEdits([
            { kind: "style", selector: text.selector, css: "" },
            { kind: "select-index", selector: select.selector, index: -1 },
          ])),
        };
        await scratch.close();
        const ratioOf = (cell: string, image: Image) => measure(cellRect(cell), image, "strict");
        const limit = passRatio.data;
        const show = (ratio: number | null) => (ratio === null ? "n/a" : percent(ratio));
        const rightText = ratioOf(text.cell, shots.right);
        const rightSelect = ratioOf(select.cell, shots.right);
        control(
          "small-change-real-values-match",
          rightText !== null && rightText <= limit && rightSelect !== null && rightSelect <= limit,
          `replay given the real values: input-text ${show(rightText)}, select ${show(rightSelect)} (limit ${percent(limit)})`,
        );
        for (const [name, cell, image] of [
          ["small-change-one-character-fails", text.cell, shots.oneChar],
          ["small-change-2px-shift-fails", text.cell, shots.shift],
          ["small-change-blank-select-fails", select.cell, shots.blank],
        ] as const) {
          const ratio = ratioOf(cell, image);
          control(name, ratio !== null && ratio > limit, `${cell}: diff ${show(ratio)} (must exceed ${percent(limit)})`);
        }
      }
    }
  } finally {
    for (const renderer of renderers.values()) await renderer.close();
  }

  // Data cells: the typed or private values must be in rrweb's own data under the cell.
  for (const cell of spec.cells) {
    if (!cell.stream) continue;
    const facts = docs.map((doc) => streamFacts(doc.events, cell.name));
    const missing = cell.stream.filter((check) => !facts.some((f) => streamHolds(f, check)));
    row("stream", cell, {
      metric: "stream",
      value: null,
      lagMs: null,
      kind: missing.length ? "stream" : "ok",
      reason: missing.length ? `rrweb data under the cell lacks ${missing.map(describeCheck).join(", ")}` : "",
    });
  }
}

interface Run {
  rows: Row[];
  controls: Control[];
}

async function runCorpus(label: string): Promise<Run> {
  const runDir = path.join(outDir, label);
  const mediaDir = path.join(outDir, "media");
  const browser = await launchChromium(packageRoot);
  const run: Run = { rows: [], controls: [] };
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
        await judge(browser, capture, { ...run, dir: path.join(runDir, `${spec.name}-dpr${dpr}`) });
      }
    }
  } finally {
    await browser.close();
  }
  const html = await replayPlayerHTML();
  run.controls.push({
    name: "render-page-csp-matches-player",
    page: "-",
    dpr: 0,
    verdict: html.includes(`content="${playerCSP}"`) ? "pass" : "fail",
    detail: "the render page sends the production player's Content-Security-Policy",
  });
  // A cell no probe measured cannot have a verdict.
  for (const page of corpus) {
    for (const cell of page.cells) {
      for (const dpr of dprs) {
        const seen = run.rows.some((r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr);
        run.controls.push({
          name: "cell-measured",
          page: page.name,
          dpr,
          verdict: seen ? "pass" : "fail",
          detail: seen ? cell.name : `${cell.name}: no probe measured the cell`,
        });
      }
    }
  }
  if (!run.controls.some((c) => c.name === "negative-control-hidden-cell-fails")) {
    run.controls.push({ name: "negative-control-hidden-cell-fails", page: "-", dpr: 0, verdict: "fail", detail: "did not run" });
  }
  for (const name of ["small-change-one-character-fails", "small-change-2px-shift-fails", "small-change-blank-select-fails"]) {
    if (!run.controls.some((c) => c.name === name)) {
      run.controls.push({ name, page: "data", dpr: 1, verdict: "fail", detail: "did not run" });
    }
  }
  return run;
}

type Observed = Map<string, { class: CellClass; perDpr: Map<DprKey, CellBaseline> }>;

/**
 * Per cell and DPR: every row with its kind and value, and the cell verdict. The verdict
 * ignores blur rows; it is `pass` only when every other row is ok in every run given.
 * For a baseline, a row is `unstable` when its kind differs between runs or a value lies
 * within `ratchet.nearLimit` of the limit.
 */
function observe(runs: Run[], { baseline }: { baseline: boolean }): Observed {
  const cells: Observed = new Map();
  for (const page of corpus) {
    for (const cell of page.cells) {
      const perDpr = new Map<DprKey, CellBaseline>();
      for (const dpr of dprs) {
        const mine = runs.map((run) => run.rows.filter((r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr));
        const keys = new Set(mine.flat().map(rowKey));
        const merged: Record<string, RowBaseline> = {};
        for (const key of [...keys].sort()) {
          const found = mine.map((rows) => rows.find((r) => rowKey(r) === key));
          const kinds = new Set(found.map((r) => r?.kind ?? "missing"));
          const values = found.flatMap((r) => (r && r.value !== null ? [r.value] : []));
          const [kind] = [...kinds];
          // A baseline value this close to the limit is a coin toss on the next run.
          const limit = limitOf(cell);
          const nearLimit = baseline && !key.endsWith("/stream") &&
            values.some((v) => Math.abs(v - limit) <= limit * ratchet.nearLimit);
          merged[key] = {
            kind: kinds.size === 1 && kind !== undefined && kind !== "missing" && !nearLimit ? kind : "unstable",
            value: values.length ? Math.max(...values) : null,
          };
        }
        const verdictRows = Object.entries(merged).filter(([key]) => !key.endsWith("/blur"));
        const failing = verdictRows.filter(([, r]) => r.kind !== "ok" && r.kind !== "n/a");
        const lags = mine.flat().flatMap((r) => (r.kind === "ok" && r.metric === "pixels" && r.lagMs !== null ? [r.lagMs] : []));
        const first = failing[0];
        const firstRow = first ? mine.flat().find((r) => rowKey(r) === first[0] && r.kind !== "ok") : undefined;
        perDpr.set(dprKey(dpr), {
          verdict: !applies(cell, dpr) ? "n/a" : verdictRows.length && !failing.length ? "pass" : "known-gap",
          reason: !applies(cell, dpr)
            ? `only meaningful at DPR ${cell.dprs?.join(", ")}`
            : !verdictRows.length
              ? "no probe measured the cell"
              : first
                ? `${failing.length}/${verdictRows.length} rows fail; ${first[0]}: ${first[1].kind === "unstable" ? "verdict differs between runs" : firstRow?.reason ?? first[1].kind}`
                : "",
          maxLagMs: lags.length ? Math.max(...lags) : null,
          rows: merged,
        });
      }
      cells.set(cellKey(page.name, cell.name), { class: cell.class, perDpr });
    }
  }
  return cells;
}

/** Compares one run with the stored baseline, row by row. */
function compareWithBaseline(observed: Observed, thresholds: Thresholds): string[] {
  const failures: string[] = [];
  for (const key of Object.keys(thresholds.cells)) {
    if (!observed.has(key)) failures.push(`${key}: in thresholds.json but not in the corpus`);
  }
  for (const [key, cell] of observed) {
    const expected = thresholds.cells[key];
    if (!expected) {
      failures.push(`${key}: missing from thresholds.json`);
      continue;
    }
    if (expected.class !== cell.class) failures.push(`${key}: class ${cell.class}, thresholds say ${expected.class}`);
    for (const [dpr, result] of cell.perDpr) {
      const want = expected[dpr];
      for (const rowName of Object.keys(want.rows)) {
        if (!result.rows[rowName]) failures.push(`${key} ${dpr} ${rowName}: row in thresholds.json was not measured`);
      }
      for (const [rowName, got] of Object.entries(result.rows)) {
        const base = want.rows[rowName];
        const where = `${key} ${dpr} ${rowName}`;
        if (!base) {
          failures.push(`${where}: new row (${got.kind}); rerun with FIDELITY_UPDATE=1`);
          continue;
        }
        // In a temporal known-gap cell one row can land on either side of the limit by
        // animation phase alone, so an ok/fail flip there is judged for the whole cell
        // below; its value is still held to the cell's ceiling.
        const temporalGap = cell.class === "temporal" && want.verdict === "known-gap";
        const phaseFlip = temporalGap && (base.kind === "ok" || got.kind === "ok");
        if (base.kind !== "unstable" && base.kind !== got.kind && !phaseFlip) {
          failures.push(
            base.kind === "ok"
              ? `${where}: regressed: ${got.kind} (${got.value ?? "no value"})`
              : got.kind === "ok"
                ? `${where}: known gap now passes; rerun with FIDELITY_UPDATE=1 to keep the gain`
                : `${where}: failure kind changed from ${base.kind} to ${got.kind}`,
          );
          continue;
        }
        const metric = rowName.endsWith("/cursor") ? "cursor" : rowName.endsWith("/blur") ? "blur" : "pixels";
        const measuredKind =
          temporalGap || base.kind === "unstable" || base.kind === "diff" || base.kind === "blur" || base.kind === "cursor";
        // A temporal row's value depends on the animation phase at the freeze, which shifts
        // with host speed, so it is held to the cell's ceiling for that metric instead.
        const ceiling =
          cell.class === "temporal"
            ? Math.max(...Object.entries(want.rows).flatMap(([name, r]) => (name.endsWith(`/${metric}`) && r.value !== null ? [r.value] : [])))
            : base.value;
        if (measuredKind && ceiling !== null && Number.isFinite(ceiling) && got.value !== null && got.value > ratchetBound(ceiling, metric)) {
          failures.push(`${where}: rose from ${ceiling} to ${got.value} (bound ${ratchetBound(ceiling, metric).toFixed(5)})`);
        }
      }
      if (cell.class === "temporal" && want.verdict === "known-gap" && result.verdict === "pass") {
        failures.push(`${key} ${dpr}: known gap now passes in every row; rerun with FIDELITY_UPDATE=1 to keep the gain`);
      }
      const lag = result.maxLagMs;
      // Lag is held only where the cell passes; in a known-gap cell an ok row is chance.
      if (want.verdict === "pass" && lag !== null && want.maxLagMs !== null && lag > want.maxLagMs) {
        failures.push(`${key} ${dpr}: replay lag rose from ${want.maxLagMs} ms to ${lag} ms`);
      }
    }
  }
  return failures;
}

function summary(observed: Observed): Record<string, Record<DprKey, Record<CellBaseline["verdict"], number>>> {
  const out: Record<string, Record<DprKey, Record<CellBaseline["verdict"], number>>> = {};
  for (const [key, cell] of observed) {
    for (const group of [key.split("/")[0] ?? key, "all"]) {
      const entry = (out[group] ??= {
        dpr1: { pass: 0, "known-gap": 0, "n/a": 0 },
        dpr2: { pass: 0, "known-gap": 0, "n/a": 0 },
      });
      for (const [dpr, result] of cell.perDpr) entry[dpr][result.verdict]++;
    }
  }
  return out;
}

test("replay fidelity gate", async () => {
  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });
  await generateVideo(path.join(outDir, "media"));

  // Writing a baseline takes three runs; a row whose kind differs between them is unstable.
  // Two runs were not enough: the charts p1 probe lands in echarts' fast initial animation.
  const runs: Run[] = [await runCorpus("run-1")];
  if (updating) runs.push(await runCorpus("run-2"), await runCorpus("run-3"));
  const observed = observe(runs, { baseline: updating });
  const controls = runs.flatMap((run, i) => run.controls.map((c) => ({ ...c, run: i + 1 })));
  await writeJSON(path.join(outDir, "fidelity-report.json"), {
    renderOptions: productionRenderOptions,
    passRatio,
    matchSettings,
    pointerTolerancePx,
    lagWindowMs,
    ratchet,
    summary: summary(observed),
    controls,
    cells: Object.fromEntries([...observed].map(([key, cell]) => [key, Object.fromEntries(cell.perDpr)])),
    rows: runs.map((run) => run.rows),
  });

  const failures: string[] = [];
  for (const c of controls) {
    if (c.verdict === "fail") failures.push(`run ${c.run}: control ${c.name} failed on ${c.page} DPR ${c.dpr}: ${c.detail}`);
  }

  if (updating) {
    const next: Thresholds = { version: 2, cells: {} };
    for (const [key, cell] of observed) {
      const dpr1 = cell.perDpr.get("dpr1");
      const dpr2 = cell.perDpr.get("dpr2");
      if (!dpr1 || !dpr2) throw new Error(`${key}: missing DPR result`);
      next.cells[key] = { class: cell.class, dpr1, dpr2 };
    }
    const before = parse(verdictsSchema, await readJSON(thresholdsFile), "thresholds.json");
    const downgrades: string[] = [];
    for (const [key, cell] of Object.entries(next.cells)) {
      for (const dpr of ["dpr1", "dpr2"] as const) {
        const was = before.cells[key]?.[dpr].verdict;
        if (was === "pass" && cell[dpr].verdict === "known-gap") {
          downgrades.push(`${key} ${dpr}: pass -> known-gap (${cell[dpr].reason})`);
        }
      }
    }
    for (const line of downgrades) console.log(`downgrade: ${line}`);
    if (downgrades.length && !allowRegress) {
      failures.push(`${downgrades.length} cell(s) would go from pass to known-gap; set FIDELITY_ALLOW_REGRESS=1 to record them`);
    }
    if (failures.length === 0) await writeJSON(thresholdsFile, next);
  } else {
    const thresholds = parse(thresholdsSchema, await readJSON(thresholdsFile), "thresholds.json");
    failures.push(...compareWithBaseline(observed, thresholds));
  }
  console.log(JSON.stringify(summary(observed).all));
  assert.deepEqual(failures, [], `Fidelity gate failed; see ${path.join(outDir, "fidelity-report.json")}`);
}, 60 * 60_000);

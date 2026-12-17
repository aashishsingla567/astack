import type { BrowserContext } from "@playwright/test";
import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { PNG } from "pngjs";
import { writeJSON } from "../../src/fsutil.ts";
import { command, readJSON } from "../../src/proc.ts";
import { launchChromium } from "../../src/project.ts";
import { renderPageDocument } from "../../src/render/page.ts";
import { EventType } from "../../src/rrweb-events.ts";
import { parse, z, type ReplayDocument, type RrwebEvent } from "../../src/schemas.ts";
import { isRecord } from "../../src/util.ts";
import { corpus, type CellClass, type CellSpec, type PageSpec, type StreamCheck } from "../../examples/deviations/corpus.ts";
import { startCorpusServers } from "../../examples/deviations/server.ts";
import { capturePage, probeMarkerSchema, probeTag, seekMarkerSchema, seekTag, type Capture, type CellRect } from "./capture.ts";
import {
  bytesTolerance,
  crop,
  decodePng,
  diffRatio,
  downsample,
  dprReferenceMargin,
  lagToleranceMs,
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
import { openRenderer, productionRenderOptions, renderDpr, type Renderer } from "./render.ts";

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
/**
 * Why a row failed, or `ok`. `truncated` means the probe came after the point where the
 * recorder stopped and reported that it hit its cap; `marker-missing` means the marker is
 * gone without such a report.
 */
const rowKind = z.enum(["ok", "diff", "blur", "stream", "cursor", "truncated", "marker-missing", "no-snapshot", "outside-frame", "unsettled", "n/a"]);
type RowKind = z.infer<typeof rowKind>;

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

/**
 * Every kind the row showed across the baseline runs, sorted, and its highest value. A row
 * with more than one kind is unstable.
 */
const rowBaselineSchema = z.strictObject({
  kinds: z.array(rowKind),
  value: z.number().nullable(),
});
const cellBaselineSchema = z.strictObject({
  verdict: z.enum(["pass", "known-gap", "n/a"]),
  reason: z.string(),
  maxLagMs: z.number().nullable(),
  rows: z.record(z.string(), rowBaselineSchema),
});
/**
 * Per page and DPR: the earliest probe, by index, that the recorder's cap cut off in any
 * baseline run (null when no run was cut), and the most bytes any run recorded.
 */
const pageBaselineSchema = z.strictObject({
  earliestCut: z.number().nullable(),
  bytes: z.number(),
});
const thresholdsSchema = z.strictObject({
  version: z.literal(4),
  pages: z.record(z.string(), z.strictObject({ dpr1: pageBaselineSchema, dpr2: pageBaselineSchema })),
  cells: z.record(
    z.string(),
    z.strictObject({
      class: z.enum(["static", "temporal", "data", "pointer"]),
      dpr1: cellBaselineSchema,
      dpr2: cellBaselineSchema,
    }),
  ),
});
/** The previous baseline, readable from this and the earlier format, to print what changed. */
const previousCellSchema = z.object({
  verdict: z.string(),
  rows: z.record(z.string(), z.object({ kind: z.string().optional(), kinds: z.array(z.string()).optional(), value: z.number().nullable() })),
});
const previousSchema = z.object({
  cells: z.record(z.string(), z.object({ dpr1: previousCellSchema, dpr2: previousCellSchema })),
});
type RowBaseline = z.infer<typeof rowBaselineSchema>;
type PageBaseline = z.infer<typeof pageBaselineSchema>;
type CellBaseline = z.infer<typeof cellBaselineSchema>;
type Thresholds = z.infer<typeof thresholdsSchema>;

interface ProbeEvent {
  documentIndex: number;
  /** Position of the marker in its document's events. */
  eventIndex: number;
  timestamp: number;
  dpr: number;
}

/** Where each probe's seek marker sits: document and position in its events. */
function seekEvents(docs: ReplayDocument[]): Map<string, { documentIndex: number; eventIndex: number }> {
  const found = new Map<string, { documentIndex: number; eventIndex: number }>();
  for (const [documentIndex, doc] of docs.entries()) {
    for (const [eventIndex, event] of doc.events.entries()) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== seekTag) continue;
      const marker = parse(seekMarkerSchema, event.data.payload, "seek marker");
      found.set(marker.id, { documentIndex, eventIndex });
    }
  }
  return found;
}

function probeEvents(docs: ReplayDocument[]): Map<string, ProbeEvent> {
  const found = new Map<string, ProbeEvent>();
  for (const [documentIndex, doc] of docs.entries()) {
    for (const [eventIndex, event] of doc.events.entries()) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== probeTag) continue;
      const marker = parse(probeMarkerSchema, event.data.payload, "probe marker");
      found.set(marker.id, { documentIndex, eventIndex, timestamp: event.timestamp, dpr: marker.dpr });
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
const textual = (cell: CellSpec) => cell.class === "data" || cell.text === true;
/**
 * At DPR 2 the replay renders at DPR 1, and a DPR-2 glyph box-filtered down never equals a
 * DPR-1 glyph: even in loose mode the right text measures about 5%, as much as one wrong
 * character. So a text or data cell that also exists at DPR 1 takes its DPR-2 verdict
 * against the DPR-1 real capture of the same page and probe, in strict mode. Every other
 * cell compares with its DPR-2 real cell box-filtered down, in loose mode.
 */
const fromDpr1 = (cell: CellSpec, dpr: number) => dpr !== 1 && textual(cell) && applies(cell, 1);
const modeOf = (cell: CellSpec, dpr: number): MatchMode =>
  textual(cell) && (dpr === 1 || fromDpr1(cell, dpr)) ? "strict" : "loose";

/** The DPR-1 real screenshot and cell rects of each probe, keyed by probe id. */
type Reference = Map<string, { image: Image; cells: CellRect[] }>;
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
  {
    rows,
    controls,
    dir,
    reference,
    seenCsps,
    seenApis,
    settleTimeoutMs,
    installAssetRoutes,
  }: {
    rows: Row[];
    controls: Control[];
    dir: string;
    reference: Reference | null;
    seenCsps: Array<string | null>;
    seenApis: boolean[];
    settleTimeoutMs?: number;
    installAssetRoutes?: (context: BrowserContext) => Promise<void>;
  },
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

  // Control: every probe marker is in the recording, or the recorder reported that it hit
  // its cap and only the probes after that point are missing. Where the cap falls depends
  // on host speed; that it is reported and keeps a whole prefix does not.
  const cutAt = capture.shots.findIndex((shot) => !probes.has(shot.id));
  const reportedCut = Boolean(recording.truncated);
  const cutIsSuffix = cutAt === -1 || capture.shots.slice(cutAt).every((shot) => !probes.has(shot.id));
  control(
    "recording-complete-or-reported-truncated",
    cutAt === -1 || (reportedCut && cutIsSuffix),
    cutAt === -1
      ? "every probe marker recorded"
      : `markers missing from ${capture.shots[cutAt]?.id ?? "?"} on; recorder reported truncation: ${reportedCut}; missing probes form a suffix: ${cutIsSuffix}`,
  );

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
  // Control: seeking CSS and Web Animations to the probe's scheduled time changes no DOM
  // node, so rrweb records no event between the seek marker and the probe marker.
  const seeks = seekEvents(docs);
  for (const shot of capture.shots) {
    const marker = probes.get(shot.id);
    if (shot.seek.animations === 0 || !marker) continue;
    const seek = seeks.get(shot.id);
    if (!seek || seek.documentIndex !== marker.documentIndex || seek.eventIndex > marker.eventIndex) {
      control(
        "animation-seek-records-nothing",
        false,
        `${shot.id}: seek marker ${seek ? `in document ${seek.documentIndex} at ${seek.eventIndex}` : "missing"}; probe marker in document ${marker.documentIndex} at ${marker.eventIndex}`,
      );
      continue;
    }
    const recorded = (docs[marker.documentIndex]?.events ?? [])
      .slice(seek.eventIndex + 1, marker.eventIndex)
      .filter((e) => e.type !== EventType.Custom);
    const described = recorded.map((e) => `type ${e.type} ${JSON.stringify(e.data ?? null).slice(0, 300)}`);
    control(
      "animation-seek-records-nothing",
      recorded.length === 0,
      `${shot.id}: ${shot.seek.animations} animation(s) sought to ${shot.seek.atMs} ms; rrweb recorded ${recorded.length} event(s) between the seek and the marker${described.length ? `: ${described.join("; ")}` : ""}`,
    );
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
  const trackRenderer = (renderer: Renderer): Renderer => {
    seenCsps.push(renderer.csp);
    seenApis.push(renderer.hasRenderApi);
    return renderer;
  };
  const scratchAt = async (event: ProbeEvent, doc: ReplayDocument): Promise<Renderer> => {
    const scratch = trackRenderer(
      await openRenderer({ browser, events: doc.events, recordedDpr: event.dpr }),
    );
    try {
      const shot = await scratch.shotAt(event.timestamp);
      if (shot.unsettled !== null) {
        throw new Error(`scratch renderer unsettled at ${event.timestamp}: ${shot.unsettled}`);
      }
      return scratch;
    } catch (error) {
      await scratch.close();
      throw error;
    }
  };
  try {
    for (const shot of capture.shots) {
      const real = decodePng(shot.png);
      await fs.writeFile(path.join(dir, `${shot.id}-real.png`), shot.png);
      // Control: a cell whose DPR-2 verdict uses the DPR-1 capture (`fromDpr1`) must show
      // the same content on the DPR-2 real page. Box-filtered down, it must match the DPR-1
      // real cell in loose mode within `dprReferenceMargin`.
      for (const rect of shot.payload.cells) {
        const cell = cellSpec(spec, rect.name);
        if (!fromDpr1(cell, dpr)) continue;
        const dpr1Shot = reference?.get(shot.id);
        const dpr1Rect = dpr1Shot?.cells.find((c) => c.name === rect.name);
        const dpr1Cell = dpr1Shot && dpr1Rect ? crop(dpr1Shot.image, dpr1Rect, 1) : null;
        const dpr2Cell = crop(real, rect, dpr);
        const ratio = dpr1Cell && dpr2Cell ? diffRatio(dpr1Cell, downsample(dpr2Cell, dpr), "loose") : null;
        control(
          "dpr2-real-matches-dpr1-reference",
          ratio !== null && ratio <= dprReferenceMargin,
          `${shot.id} ${cell.name}: DPR-2 real cell box-filtered down vs DPR-1 real cell, loose: ${ratio === null ? "no DPR-1 reference" : percent(ratio)} (margin ${percent(dprReferenceMargin)})`,
        );
      }
      const event = probes.get(shot.id);
      const doc = event ? docs[event.documentIndex] : undefined;
      const measured = shot.payload.cells.map((rect) => ({ rect, cell: cellSpec(spec, rect.name) }));
      const pointerCell = spec.cells.find((c) => c.class === "pointer");
      // The production renderer's DPR, so a probe without a frame gets the same rows,
      // blur included, as one with a frame.
      const rendererDpr = renderDpr(productionRenderOptions.dpr, dpr);
      const fail = (kind: RowKind, reason: string) => {
        for (const { cell } of measured) {
          if (!applies(cell, dpr)) {
            row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "n/a", reason: "" });
            continue;
          }
          row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind, reason });
          if (rendererDpr !== dpr) row(shot.id, cell, { metric: "blur", value: null, lagMs: null, kind, reason });
        }
      };
      if (!event || !doc) {
        if (reportedCut) fail("truncated", "probe came after the recorder hit its cap and stopped");
        else fail("marker-missing", "probe marker missing from the recording, and the recorder reported no truncation");
        continue;
      }
      if (!doc.events.some((e) => e.type === EventType.FullSnapshot)) {
        fail("no-snapshot", "document has no full snapshot");
        continue;
      }
      const renderer =
        renderers.get(event.documentIndex) ??
        trackRenderer(
          await openRenderer({
            browser,
            events: doc.events,
            recordedDpr: event.dpr,
            settleTimeoutMs,
            installAssetRoutes,
          }),
        );
      renderers.set(event.documentIndex, renderer);
      const scale = dpr / renderer.dpr;
      const rendered = await renderer.shotAt(event.timestamp);
      await fs.writeFile(path.join(dir, `${shot.id}-replay.png`), rendered.png);
      if (rendered.unsettled !== null) {
        fail("unsettled", rendered.unsettled);
        continue;
      }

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

      const probeFrame = decodePng(rendered.png);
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
      let candidateUnsettled: string | null = null;

      // The verdict compares at the replay's DPR: the real cell is brought down to it, or,
      // for text and data cells at DPR 2, taken from the DPR-1 capture (see `fromDpr1`).
      const dpr1Shot = reference?.get(shot.id);
      const measure = (rect: CellRect, image: Image, cell: CellSpec): number | null => {
        const replayCell = crop(image, rect, renderer.dpr);
        if (!replayCell) return null;
        const mode = modeOf(cell, dpr);
        if (fromDpr1(cell, dpr)) {
          const dpr1Rect = dpr1Shot?.cells.find((c) => c.name === rect.name);
          const realCell = dpr1Shot && dpr1Rect ? crop(dpr1Shot.image, dpr1Rect, 1) : null;
          return realCell ? diffRatio(realCell, replayCell, mode) : null;
        }
        const realCell = crop(real, rect, dpr);
        return realCell ? diffRatio(downsample(realCell, scale), replayCell, mode) : null;
      };

      for (const { rect, cell } of measured) {
        if (!applies(cell, dpr)) {
          row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "n/a", reason: `only meaningful at DPR ${cell.dprs?.join(", ")}` });
          continue;
        }
        const limit = limitOf(cell);
        // Static and data cells use the frame at the probe offset; temporal cells the best in the lag window.
        const bestOf = (pool: typeof frames) => {
          let found: { ratio: number; lagMs: number } | null = null;
          for (const frame of pool) {
            const ratio = measure(rect, frame.image, cell);
            if (ratio !== null && (!found || ratio < found.ratio)) found = { ratio, lagMs: frame.lagMs };
          }
          return found;
        };
        const temporal = cell.class === "temporal";
        let best = bestOf(temporal ? frames : frames.slice(0, 1));
        // Only a cell that needs the lag window can have its verdict changed by a frame that did not settle.
        const needsWindow = temporal && (!best || best.ratio > limit);
        if (needsWindow && !windowRendered) {
          windowRendered = true;
          for (const timestamp of candidates()) {
            const candidate = await renderer.shotAt(timestamp);
            if (candidate.unsettled !== null) {
              candidateUnsettled ??= candidate.unsettled;
              continue;
            }
            frames.push({ lagMs: event.timestamp - timestamp, image: decodePng(candidate.png) });
          }
          best = bestOf(frames);
        }
        if (needsWindow && candidateUnsettled !== null && (!best || best.ratio > limit)) {
          row(shot.id, cell, { metric: "pixels", value: null, lagMs: null, kind: "unsettled", reason: candidateUnsettled });
          if (scale !== 1) {
            row(shot.id, cell, { metric: "blur", value: null, lagMs: null, kind: "unsettled", reason: candidateUnsettled });
          }
          continue;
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
          // Blur measures sharpness, which shows in anti-aliased edges, so text cells keep the
          // strict settings here; the row does not decide the verdict.
          const blur = realCell && replayCell ? diffRatio(realCell, upscale(replayCell, scale), modeOf(cell, 1)) : null;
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
        const ratio = measure(target, hidden, cellSpec(spec, "static"));
        const baseline = pixelRow("static");
        control(
          "negative-control-hidden-cell-fails",
          baseline?.kind === "ok" && (ratio === null || ratio > passRatio.static),
          `static cell visible: ${baseline?.kind ?? "no row"} (diff ${baseline?.value ?? "n/a"}); hidden in the replay: diff ${ratio === null ? "n/a" : percent(ratio)}`,
        );
      }

      if (spec.name === "data" && shot.id === "p5-blurred") {
        // Small-change controls, at each DPR with that DPR's verdict mode: the replay is
        // given the real values, which must match, and then one small change, which must
        // fail at the data limit.
        const dataMode = modeOf(cellSpec(spec, "input-text"), dpr);
        const text = { cell: "input-text", selector: '[data-fid-cell="input-text"] input' };
        const select = { cell: "select", selector: '[data-fid-cell="select"] select' };
        const scratch = await scratchAt(event, doc);
        let shots: Record<"right" | "oneChar" | "shift" | "blank", Image>;
        try {
          shots = {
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
        } finally {
          await scratch.close();
        }
        const ratioOf = (cell: string, image: Image) => measure(cellRect(cell), image, cellSpec(spec, cell));
        const limit = passRatio.data;
        const show = (ratio: number | null) => (ratio === null ? "n/a" : percent(ratio));
        const rightText = ratioOf(text.cell, shots.right);
        const rightSelect = ratioOf(select.cell, shots.right);
        control(
          "small-change-real-values-match",
          rightText !== null && rightText <= limit && rightSelect !== null && rightSelect <= limit,
          `${dataMode} mode; replay given the real values: input-text ${show(rightText)}, select ${show(rightSelect)} (limit ${percent(limit)})`,
        );
        for (const [name, cell, image] of [
          ["small-change-one-character-fails", text.cell, shots.oneChar],
          ["small-change-2px-shift-fails", text.cell, shots.shift],
          ["small-change-blank-select-fails", select.cell, shots.blank],
        ] as const) {
          const ratio = ratioOf(cell, image);
          control(name, ratio !== null && ratio > limit, `${dataMode} mode; ${cell}: diff ${show(ratio)} (must exceed ${percent(limit)})`);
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
  /** `page/dprN` for every capture whose recorder reported that it hit its cap. */
  truncated: Set<string>;
  /** Per `page/dprN`: the index of the first probe the cap cut off (null if none) and the bytes recorded. */
  recordings: Map<string, { cutAt: number | null; bytes: number }>;
}

/** Bytes of the recorded events, counted as the recorder counts them against its cap. */
const recordedBytes = (capture: Capture): number =>
  capture.recording.documents.reduce(
    (sum, doc) => sum + doc.events.reduce((size, event) => size + Buffer.byteLength(JSON.stringify(event)), 0),
    0,
  );

async function checkUnsettledProbeControl(
  browser: Awaited<ReturnType<typeof launchChromium>>,
  dir: string,
): Promise<Control> {
  const start = 1_000_000;
  const controlSpec: PageSpec = {
    name: "unsettled-control",
    path: "/unsettled-control",
    cells: [{ name: "static", class: "static" }],
    probes: [{ id: "p1", settleMs: 10 }],
  };
  const controlCapture: Capture = {
    spec: controlSpec,
    dpr: 1,
    problems: [],
    recording: {
      version: 1,
      provider: "rrweb",
      recorderVersion: "2.2.0",
      documents: [
        {
          documentId: "doc-unsettled-control",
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
                              attributes: { src: "https://unsettled-control.invalid/hang.png" },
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
            {
              type: 5,
              timestamp: start + 20,
              data: { tag: probeTag, payload: { id: "p1", dpr: 1, viewport: { width: 320, height: 240 } } },
            },
            { type: 5, timestamp: start + 100, data: { tag: "ui-verify", payload: { kind: "end" } } },
          ],
        },
      ],
    },
    shots: [
      {
        id: "p1",
        wallTime: 10,
        png: PNG.sync.write(new PNG({ width: 320, height: 240 })),
        frozenIdentical: true,
        mediaFreeze: { from: 0, to: 0, videos: 0 },
        seek: { atMs: 10, animations: 0 },
        payload: {
          id: "p1",
          dpr: 1,
          viewport: { width: 320, height: 240 },
          cells: [{ name: "static", x: 0, y: 0, width: 10, height: 10, error: null, notReady: null, mediaTime: null }],
          pointer: null,
        },
      },
    ],
  };

  const controlRows: Row[] = [];
  await judge(browser, controlCapture, {
    rows: controlRows,
    controls: [],
    dir,
    reference: null,
    seenCsps: [],
    seenApis: [],
    settleTimeoutMs: 50,
    installAssetRoutes: async (context) => {
      let closed = false;
      const timers = new Set<ReturnType<typeof setTimeout>>();
      context.on("close", () => {
        closed = true;
        for (const t of timers) clearTimeout(t);
        timers.clear();
      });
      await context.route("https://unsettled-control.invalid/**", (route) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (closed) return;
          void route.abort("timedout");
        }, 5000);
        timers.add(timer);
      });
    },
  });

  const row = controlRows.find((r) => r.probe === "p1" && r.cell === "static" && r.metric === "pixels");
  const syntheticObserved: Observed = new Map([
    [
      cellKey(controlSpec.name, "static"),
      {
        class: "static",
        perDpr: new Map<DprKey, CellBaseline>([
          [
            "dpr1",
            {
              verdict: "known-gap",
              reason: row?.reason ?? "",
              maxLagMs: null,
              rows: { "p1/pixels": { kinds: row ? [row.kind] : [], value: null } },
            },
          ],
          ["dpr2", { verdict: "n/a", reason: "", maxLagMs: null, rows: {} }],
        ]),
      },
    ],
  ]);
  const syntheticThresholds: Thresholds = {
    version: 4,
    pages: {},
    cells: {
      "unsettled-control/static": {
        class: "static",
        dpr1: { verdict: "pass", reason: "", maxLagMs: null, rows: { "p1/pixels": { kinds: ["ok"], value: 0 } } },
        dpr2: { verdict: "n/a", reason: "", maxLagMs: null, rows: {} },
      },
    },
  };
  const gateFailures = compareWithBaseline(syntheticObserved, syntheticThresholds);
  const ok =
    row?.kind === "unsettled" &&
    row.reason.length > 0 &&
    gateFailures.some((failure) => failure.includes("unsettled"));

  return {
    name: "unsettled-probe-fails",
    page: "-",
    dpr: 0,
    verdict: ok ? "pass" : "fail",
    detail: row
      ? `never-loading image probe produced kind=${row.kind} (${row.reason}); gateFailures=${gateFailures.length}`
      : "never-loading image probe produced no row",
  };
}

async function runCorpus(label: string): Promise<Run> {
  const runDir = path.join(outDir, label);
  const mediaDir = path.join(outDir, "media");
  const browser = await launchChromium(packageRoot);
  const run: Run = { rows: [], controls: [], truncated: new Set(), recordings: new Map() };
  const seenCsps: Array<string | null> = [];
  const seenApis: boolean[] = [];
  try {
    for (const spec of corpus) {
      let reference: Reference | null = null;
      for (const dpr of dprs) {
        const servers = await startCorpusServers({ mediaDir });
        let capture: Capture;
        try {
          capture = await capturePage({ browser, spec, origin: servers.local, dpr });
        } finally {
          // Rendering happens with both origins gone, so nothing can load from them.
          await servers.stop();
        }
        if (capture.recording.truncated) run.truncated.add(`${spec.name}/${dprKey(dpr)}`);
        const markers = probeEvents(capture.recording.documents);
        const cutAt = capture.shots.findIndex((shot) => !markers.has(shot.id));
        run.recordings.set(`${spec.name}/${dprKey(dpr)}`, { cutAt: cutAt === -1 ? null : cutAt, bytes: recordedBytes(capture) });
        await judge(browser, capture, {
          rows: run.rows,
          controls: run.controls,
          dir: path.join(runDir, `${spec.name}-dpr${dpr}`),
          reference: dpr === 1 ? null : reference,
          seenCsps,
          seenApis,
        });
        if (dpr === 1) {
          reference = new Map(capture.shots.map((shot) => [shot.id, { image: decodePng(shot.png), cells: shot.payload.cells }]));
        }
      }
    }
    run.controls.push(await checkUnsettledProbeControl(browser, path.join(runDir, "_control-unsettled")));
  } finally {
    await browser.close();
  }
  const prodDoc = await renderPageDocument();
  const normalizeCsp = (csp: string) => csp.replace(/'nonce-[A-Za-z0-9_-]+'/g, "'nonce-<NONCE>'");
  const expectedCspPattern = normalizeCsp(prodDoc.csp);
  const hasMetaCsp = /http-equiv\s*=\s*["']?content-security-policy/i.test(prodDoc.html);
  const cspMatches =
    !hasMetaCsp &&
    seenCsps.length > 0 &&
    seenCsps.every(
      (csp) =>
        csp !== null &&
        /'nonce-[A-Za-z0-9_-]{16,}'/.test(csp) &&
        normalizeCsp(csp) === expectedCspPattern,
    );
  const apiPresent = seenApis.length === seenCsps.length && seenApis.every(Boolean);
  const matchesProduction = cspMatches && apiPresent;
  run.controls.push({
    name: "gate-uses-production-render-page",
    page: "-",
    dpr: 0,
    verdict: matchesProduction ? "pass" : "fail",
    detail: matchesProduction
      ? `gate route served the production render-page CSP header and exposed window.uiVerifyRender across ${seenCsps.length} renderer session(s)`
      : `gate render-page check failed (sessions: ${seenCsps.length}, cspOk: ${cspMatches}, apiPresent: ${apiPresent}, firstCsp: ${seenCsps[0] ?? "none"})`,
  });
  // A cell no probe measured cannot have a verdict. Only a pixel row (a cursor row for the
  // pointer cell) counts: a stream row exists even when the cell is missing from the page.
  for (const page of corpus) {
    for (const cell of page.cells) {
      const metric: Metric = cell.class === "pointer" ? "cursor" : "pixels";
      for (const dpr of dprs) {
        const seen = run.rows.some(
          (r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr && r.metric === metric,
        );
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
  for (const name of ["small-change-real-values-match", "small-change-one-character-fails", "small-change-2px-shift-fails", "small-change-blank-select-fails"]) {
    for (const dpr of dprs) {
      if (!run.controls.some((c) => c.name === name && c.dpr === dpr)) {
        run.controls.push({ name, page: "data", dpr, verdict: "fail", detail: "did not run" });
      }
    }
  }
  // The motion page always runs CSS and Web Animations, so its probes must have sought some.
  for (const dpr of dprs) {
    if (!run.controls.some((c) => c.name === "animation-seek-records-nothing" && c.page === "motion" && c.dpr === dpr)) {
      run.controls.push({ name: "animation-seek-records-nothing", page: "motion", dpr, verdict: "fail", detail: "no probe sought an animation" });
    }
  }
  if (!run.controls.some((c) => c.name === "dpr2-real-matches-dpr1-reference" && c.page === "data")) {
    run.controls.push({ name: "dpr2-real-matches-dpr1-reference", page: "data", dpr: 2, verdict: "fail", detail: "did not run" });
  }
  return run;
}

type Observed = Map<string, { class: CellClass; perDpr: Map<DprKey, CellBaseline> }>;

/** Rows whose value is a measurement: a diff ratio or a cursor distance. */
const measuredKinds: readonly RowKind[] = ["diff", "blur", "cursor"];
const sameKinds = (row: RowBaseline, kind: RowKind) => row.kinds.length === 1 && row.kinds[0] === kind;

/**
 * Per cell and DPR: every row with the set of kinds it showed across the runs given and its
 * highest value, and the cell verdict. A row is unstable when it showed more than one kind,
 * that is when its kind differs between runs or its values lie on both sides of the limit;
 * identical values near the limit stay one kind. On a page and DPR where the recorder
 * reported truncation in any run, every probe row also gets `truncated`, because a faster
 * host hits the cap earlier. The verdict ignores blur rows; it is `pass` only when every
 * other row is ok (or n/a) in every run. A row missing from some runs is a problem.
 */
function observe(runs: Run[], problems: string[]): Observed {
  const cells: Observed = new Map();
  for (const page of corpus) {
    for (const cell of page.cells) {
      const perDpr = new Map<DprKey, CellBaseline>();
      for (const dpr of dprs) {
        const cut = runs.some((run) => run.truncated.has(`${page.name}/${dprKey(dpr)}`));
        const mine = runs.map((run) => run.rows.filter((r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr));
        const keys = new Set(mine.flat().map(rowKey));
        const merged: Record<string, RowBaseline> = {};
        for (const key of [...keys].sort()) {
          const found = mine.flatMap((rows) => rows.filter((r) => rowKey(r) === key));
          if (found.length !== runs.length) {
            problems.push(`${cellKey(page.name, cell.name)} dpr${dpr} ${key}: measured in ${found.length} of ${runs.length} runs`);
          }
          const kinds = new Set(found.map((r) => r.kind));
          // An unsettled frame is never a baseline kind: it fails check and update runs alike.
          const unsettled = found.find((r) => r.kind === "unsettled");
          if (unsettled) {
            problems.push(`${cellKey(page.name, cell.name)} dpr${dpr} ${key}: unsettled frame (${unsettled.reason})`);
          }
          if (cut && !key.endsWith("/stream") && !kinds.has("n/a")) kinds.add("truncated");
          const values = found.flatMap((r) => (r.value !== null ? [r.value] : []));
          merged[key] = { kinds: [...kinds].sort(), value: values.length ? Math.max(...values) : null };
        }
        const verdictRows = Object.entries(merged).filter(([key]) => !key.endsWith("/blur"));
        const failing = verdictRows.filter(([, r]) => !sameKinds(r, "ok") && !sameKinds(r, "n/a"));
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
                ? `${failing.length}/${verdictRows.length} rows fail; ${first[0]}: ${first[1].kinds.length > 1 ? `kind differs between runs (${first[1].kinds.join(", ")})` : firstRow?.reason ?? first[1].kinds.join(", ")}`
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

/** Per page and DPR, across the runs given: the earliest cut probe and the most bytes recorded. */
function observePages(runs: Run[], problems: string[]): Thresholds["pages"] {
  const pages: Thresholds["pages"] = {};
  for (const page of corpus) {
    const perDpr = (dpr: number): PageBaseline => {
      const found = runs.flatMap((run) => {
        const recording = run.recordings.get(`${page.name}/${dprKey(dpr)}`);
        return recording ? [recording] : [];
      });
      if (found.length !== runs.length) problems.push(`${page.name} dpr${dpr}: recorded in ${found.length} of ${runs.length} runs`);
      const cuts = found.flatMap((r) => (r.cutAt === null ? [] : [r.cutAt]));
      return { earliestCut: cuts.length ? Math.min(...cuts) : null, bytes: Math.max(0, ...found.map((r) => r.bytes)) };
    };
    pages[page.name] = { dpr1: perDpr(1), dpr2: perDpr(2) };
  }
  return pages;
}

/**
 * Holds each recording to its baseline. A capture the cap cuts off more than one probe
 * earlier than the earliest cut of any baseline run, or one that records more than
 * `bytesTolerance` above the largest baseline run, means the recorder now spends more
 * bytes on the same page. Without this, a cut probe's rows read `truncated` and pass.
 */
function compareRecordings(pages: Thresholds["pages"], thresholds: Thresholds): string[] {
  const failures: string[] = [];
  for (const [name, page] of Object.entries(pages)) {
    const expected = thresholds.pages[name];
    if (!expected) {
      failures.push(`${name}: recording missing from thresholds.json`);
      continue;
    }
    for (const dpr of ["dpr1", "dpr2"] as const) {
      const got = page[dpr];
      const want = expected[dpr];
      if (got.earliestCut !== null) {
        const allowed = want.earliestCut === null ? null : want.earliestCut - 1;
        if (allowed === null || got.earliestCut < allowed) {
          failures.push(
            `${name} ${dpr}: recorder cap cut probe index ${got.earliestCut}; baseline runs ${want.earliestCut === null ? "were never cut" : `cut no earlier than index ${want.earliestCut}`} (one probe of margin)`,
          );
        }
      }
      const bound = Math.round(want.bytes * (1 + bytesTolerance));
      if (got.bytes > bound) {
        failures.push(`${name} ${dpr}: recorded ${got.bytes} bytes, above ${bound} (baseline ${want.bytes} + ${bytesTolerance * 100}%)`);
      }
    }
  }
  return failures;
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
    const temporal = cell.class === "temporal";
    for (const [dpr, result] of cell.perDpr) {
      const want = expected[dpr];
      for (const rowName of Object.keys(want.rows)) {
        if (!result.rows[rowName]) failures.push(`${key} ${dpr} ${rowName}: row in thresholds.json was not measured`);
      }
      for (const [rowName, got] of Object.entries(result.rows)) {
        const base = want.rows[rowName];
        const where = `${key} ${dpr} ${rowName}`;
        if (!base) {
          failures.push(`${where}: new row (${got.kinds.join(", ")}); rerun with FIDELITY_UPDATE=1`);
          continue;
        }
        // A row the recorder's cap cut off in every baseline run has nothing to hold a
        // slower host's measurement to; the truncation control still checks the cap.
        const neverMeasured = sameKinds(base, "truncated");
        const unseen = got.kinds.filter((kind) => !base.kinds.includes(kind));
        // A temporal row that only ever failed with a measurement (diff or blur) and now
        // passes is judged with its cell below: one row passing can be the phase.
        const failedOnly = base.kinds.every((kind) => measuredKinds.includes(kind));
        if (temporal && failedOnly && unseen.length && unseen.every((kind) => kind === "ok")) continue;
        if (unseen.length && !neverMeasured) {
          const kind = unseen.join(", ");
          failures.push(
            sameKinds(base, "ok")
              ? `${where}: regressed: ${kind} (${got.value ?? "no value"})`
              : unseen.includes("ok")
                ? `${where}: known gap now passes; rerun with FIDELITY_UPDATE=1 to keep the gain`
                : `${where}: kind ${kind} not seen in the baseline runs (${base.kinds.join(", ")})`,
          );
          continue;
        }
        if (!got.kinds.some((kind) => measuredKinds.includes(kind)) || got.value === null) continue;
        const metric = rowName.endsWith("/cursor") ? "cursor" : rowName.endsWith("/blur") ? "blur" : "pixels";
        // A stable ok row is held to its own value. A failing row of a temporal cell, stable
        // or not, can move with animation phase if a page leaves any phase to host speed,
        // so it is held to the cell's highest baseline value for that metric instead.
        const ceiling =
          temporal && (base.kinds.length > 1 || failedOnly)
            ? Math.max(...Object.entries(want.rows).flatMap(([name, r]) => (name.endsWith(`/${metric}`) && r.value !== null ? [r.value] : [])))
            : base.value;
        if (ceiling !== null && Number.isFinite(ceiling) && got.value > ratchetBound(ceiling, metric)) {
          failures.push(`${where}: rose from ${ceiling} to ${got.value} (bound ${ratchetBound(ceiling, metric).toFixed(5)})`);
        }
      }
      // A gap→pass gain is reported above, per row: a row that never passed in the baseline
      // runs and now passes reads "known gap now passes". In a temporal cell a row that only
      // ever failed with a measurement is skipped there, and the gain counts once the whole
      // cell passes. A cell with a row that passed in some baseline run and failed in another
      // can pass by chance, so it is not reported.
      const byChance = Object.entries(want.rows).some(([name, r]) => !name.endsWith("/blur") && r.kinds.length > 1 && r.kinds.includes("ok"));
      if (temporal && want.verdict === "known-gap" && result.verdict === "pass" && !byChance) {
        failures.push(`${key} ${dpr}: known gap now passes; rerun with FIDELITY_UPDATE=1 to keep the gain`);
      }
      const lag = result.maxLagMs;
      // Lag is held only where the cell passes; in a known-gap cell an ok row is chance.
      if (want.verdict === "pass" && lag !== null && want.maxLagMs !== null && lag > want.maxLagMs + lagToleranceMs) {
        failures.push(`${key} ${dpr}: replay lag rose from ${want.maxLagMs} ms to ${lag} ms (tolerance ${lagToleranceMs} ms)`);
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

  // Writing a baseline takes three runs; a row that shows more than one kind across them
  // is unstable and keeps the set of kinds it showed.
  const runs: Run[] = [await runCorpus("run-1")];
  if (updating) runs.push(await runCorpus("run-2"), await runCorpus("run-3"));
  const observeProblems: string[] = [];
  const observed = observe(runs, observeProblems);
  const recordings = observePages(runs, observeProblems);
  const controls = runs.flatMap((run, i) => run.controls.map((c) => ({ ...c, run: i + 1 })));
  await writeJSON(path.join(outDir, "fidelity-report.json"), {
    renderOptions: productionRenderOptions,
    passRatio,
    matchSettings,
    pointerTolerancePx,
    lagWindowMs,
    ratchet,
    lagToleranceMs,
    dprReferenceMargin,
    bytesTolerance,
    summary: summary(observed),
    recordings,
    controls,
    cells: Object.fromEntries([...observed].map(([key, cell]) => [key, Object.fromEntries(cell.perDpr)])),
    rows: runs.map((run) => run.rows),
  });

  const failures: string[] = [...observeProblems];
  for (const c of controls) {
    if (c.verdict === "fail") failures.push(`run ${c.run}: control ${c.name} failed on ${c.page} DPR ${c.dpr}: ${c.detail}`);
  }

  if (updating) {
    const next: Thresholds = { version: 4, pages: recordings, cells: {} };
    for (const [key, cell] of observed) {
      const dpr1 = cell.perDpr.get("dpr1");
      const dpr2 = cell.perDpr.get("dpr2");
      if (!dpr1 || !dpr2) throw new Error(`${key}: missing DPR result`);
      next.cells[key] = { class: cell.class, dpr1, dpr2 };
    }
    const before = parse(previousSchema, await readJSON(thresholdsFile), "thresholds.json");
    const downgrades: string[] = [];
    const changes: string[] = [];
    for (const [key, cell] of Object.entries(next.cells)) {
      for (const dpr of ["dpr1", "dpr2"] as const) {
        const was = before.cells[key]?.[dpr];
        const now = cell[dpr];
        if (was?.verdict === "pass" && now.verdict === "known-gap") {
          downgrades.push(`${key} ${dpr}: pass -> known-gap (${now.reason})`);
        }
        const oldRows = was?.rows ?? {};
        // Any row that leaves a stable ok is a downgrade too, also inside a known-gap cell,
        // where the verdict does not change.
        for (const [name, old] of Object.entries(oldRows)) {
          const oldKinds = old.kinds ?? (old.kind === undefined ? [] : [old.kind]);
          const fresh = now.rows[name];
          const stillOk = fresh !== undefined && sameKinds(fresh, "ok");
          if (oldKinds.length === 1 && oldKinds[0] === "ok" && !stillOk) {
            downgrades.push(`${key} ${dpr} ${name}: ok -> ${fresh ? fresh.kinds.join(", ") : "absent"} (${fresh?.value ?? "no value"})`);
          }
        }
        // Inside a gap a row can drift without changing the verdict; name every drift.
        if (was?.verdict !== "known-gap" && now.verdict !== "known-gap") continue;
        for (const name of [...new Set([...Object.keys(oldRows), ...Object.keys(now.rows)])].sort()) {
          const old = oldRows[name];
          const fresh = now.rows[name];
          const oldKinds = old ? (old.kinds ?? (old.kind === undefined ? [] : [old.kind])).join(", ") : "absent";
          const newKinds = fresh ? fresh.kinds.join(", ") : "absent";
          const oldValue = old?.value ?? null;
          const newValue = fresh?.value ?? null;
          if (oldKinds !== newKinds || oldValue !== newValue) {
            changes.push(`${key} ${dpr} ${name}: kinds ${oldKinds} -> ${newKinds}; value ${oldValue ?? "none"} -> ${newValue ?? "none"}`);
          }
        }
      }
    }
    for (const line of changes) console.log(`change: ${line}`);
    for (const line of downgrades) console.log(`downgrade: ${line}`);
    if (downgrades.length && !allowRegress) {
      failures.push(`${downgrades.length} cell(s) or row(s) would leave pass or a stable ok; set FIDELITY_ALLOW_REGRESS=1 to record them`);
    }
    if (failures.length === 0) await writeJSON(thresholdsFile, next);
  } else {
    const thresholds = parse(thresholdsSchema, await readJSON(thresholdsFile), "thresholds.json");
    failures.push(...compareWithBaseline(observed, thresholds), ...compareRecordings(recordings, thresholds));
  }
  console.log(JSON.stringify(summary(observed).all));
  assert.deepEqual(failures, [], `Fidelity gate failed; see ${path.join(outDir, "fidelity-report.json")}`);
}, 60 * 60_000);

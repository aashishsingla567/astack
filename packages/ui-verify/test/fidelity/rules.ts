import { EventType } from "../../src/rrweb-events.ts";
import { parse, z, type ReplayDocument, type RrwebEvent } from "../../src/schemas.ts";
import { isRecord } from "../../src/util.ts";
import { corpus, type CellClass, type CellSpec } from "../../examples/deviations/corpus.ts";
import {
  freezeMarkerSchema,
  freezeTag,
  mediaFreezeMarkerSchema,
  mediaFreezeTag,
  probeMarkerSchema,
  probeTag,
  type Capture,
} from "./capture.ts";
import {
  bytesTolerance,
  lagToleranceMs,
  ratchetBound,
  type MatchMode,
} from "./compare.ts";

export const dprs = [1, 2] as const;
export type DprKey = "dpr1" | "dpr2";
export const dprKey = (dpr: number): DprKey => (dpr === 2 ? "dpr2" : "dpr1");

/**
 * What one row measures.
 * - pixels: the verdict comparison, at the replay's DPR.
 * - blur: DPR-2 sharpness, the real page against the replay scaled up. Ratcheted, but it
 *   does not decide the cell verdict.
 * - stream: the rrweb data under the cell carries the cell's values.
 * - cursor: the replay cursor against the real pointer, in CSS pixels.
 */
export type Metric = "pixels" | "blur" | "stream" | "cursor";

/**
 * Why a row failed, or `ok`. `truncated` means the probe came after the point where the
 * recorder stopped and reported that it hit its cap; `marker-missing` means the marker is
 * gone without such a report.
 */
export const rowKind = z.enum([
  "ok",
  "diff",
  "blur",
  "stream",
  "cursor",
  "truncated",
  "marker-missing",
  "no-snapshot",
  "outside-frame",
  "unsettled",
  "n/a",
]);
export type RowKind = z.infer<typeof rowKind>;

export interface Row {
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

export interface Control {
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
export const rowBaselineSchema = z.strictObject({
  kinds: z.array(rowKind),
  value: z.number().nullable(),
});
export const cellBaselineSchema = z.strictObject({
  verdict: z.enum(["pass", "known-gap", "n/a"]),
  reason: z.string(),
  maxLagMs: z.number().nullable(),
  rows: z.record(z.string(), rowBaselineSchema),
});
/**
 * Per page and DPR: the earliest probe, by index, that the recorder's cap cut off in any
 * baseline run (null when no run was cut), and the most bytes any run recorded.
 */
export const pageBaselineSchema = z.strictObject({
  earliestCut: z.number().nullable(),
  bytes: z.number(),
});
export const thresholdsSchema = z.strictObject({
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
export const previousCellSchema = z.object({
  verdict: z.string(),
  rows: z.record(
    z.string(),
    z.object({
      kind: z.string().optional(),
      kinds: z.array(z.string()).optional(),
      value: z.number().nullable(),
    }),
  ),
});
export const previousSchema = z.object({
  cells: z.record(z.string(), z.object({ dpr1: previousCellSchema, dpr2: previousCellSchema })),
});

export type RowBaseline = z.infer<typeof rowBaselineSchema>;
export type PageBaseline = z.infer<typeof pageBaselineSchema>;
export type CellBaseline = z.infer<typeof cellBaselineSchema>;
export type Thresholds = z.infer<typeof thresholdsSchema>;
export type Observed = Map<string, { class: CellClass; perDpr: Map<DprKey, CellBaseline> }>;

export interface Run {
  rows: Row[];
  controls: Control[];
  /** `page/dprN` for every capture whose recorder reported that it hit its cap. */
  truncated: Set<string>;
  /** Per `page/dprN`: the index of the first probe the cap cut off (null if none) and the bytes recorded. */
  recordings: Map<string, { cutAt: number | null; bytes: number }>;
}

export interface ProbeEvent {
  documentIndex: number;
  /** Position of the marker in its document's events. */
  eventIndex: number;
  timestamp: number;
  dpr: number;
}

export const rowKey = (row: Pick<Row, "probe" | "metric">) => `${row.probe}/${row.metric}`;
export const cellKey = (page: string, cell: string) => `${page}/${cell}`;
export const applies = (cell: CellSpec, dpr: number) => !cell.dprs || cell.dprs.includes(dpr);
export const textual = (cell: CellSpec) => cell.class === "data" || cell.text === true;
/**
 * At DPR 2 the replay renders at DPR 1, and a DPR-2 glyph box-filtered down never equals a
 * DPR-1 glyph: even in loose mode the right text measures about 5%, as much as one wrong
 * character. So a text or data cell that also exists at DPR 1 takes its DPR-2 verdict
 * against the DPR-1 real capture of the same page and probe, in strict mode. Every other
 * cell compares with its DPR-2 real cell box-filtered down, in loose mode.
 */
export const fromDpr1 = (cell: CellSpec, dpr: number) => dpr !== 1 && textual(cell) && applies(cell, 1);
export const modeOf = (cell: CellSpec, dpr: number): MatchMode =>
  textual(cell) && (dpr === 1 || fromDpr1(cell, dpr)) ? "strict" : "loose";

/** Rows whose value is a measurement: a diff ratio or a cursor distance. */
export const measuredKinds: readonly RowKind[] = ["diff", "blur", "cursor"];
export const sameKinds = (row: RowBaseline, kind: RowKind) =>
  row.kinds.length === 1 && row.kinds[0] === kind;

const realTimeCells = new Set(
  corpus.flatMap((page) =>
    page.cells.filter((cell) => cell.realTime).map((cell) => cellKey(page.name, cell.name)),
  ),
);

/** Locates custom markers carrying `{ id }` across documents by event index. */
export function markerIndexById(
  docs: readonly ReplayDocument[],
  tag: string,
  schema: z.ZodType<{ id: string }>,
  what: string,
): Map<string, { documentIndex: number; eventIndex: number }> {
  const found = new Map<string, { documentIndex: number; eventIndex: number }>();
  for (const [documentIndex, doc] of docs.entries()) {
    for (const [eventIndex, event] of doc.events.entries()) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== tag) continue;
      const marker = parse(schema, event.data.payload, what);
      found.set(marker.id, { documentIndex, eventIndex });
    }
  }
  return found;
}

export function probeEvents(docs: readonly ReplayDocument[]): Map<string, ProbeEvent> {
  const found = new Map<string, ProbeEvent>();
  for (const [documentIndex, doc] of docs.entries()) {
    for (const [eventIndex, event] of doc.events.entries()) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== probeTag) continue;
      const marker = parse(probeMarkerSchema, event.data.payload, "probe marker");
      found.set(marker.id, {
        documentIndex,
        eventIndex,
        timestamp: event.timestamp,
        dpr: marker.dpr,
      });
    }
  }
  return found;
}

/** Describes non-custom events recorded strictly between `fromIndex` and `toIndex`. */
export function nonCustomEventsBetween(
  doc: ReplayDocument | undefined,
  fromIndex: number,
  toIndex: number,
): string[] {
  if (!doc || toIndex <= fromIndex + 1) return [];
  return doc.events
    .slice(fromIndex + 1, toIndex)
    .filter((e) => e.type !== EventType.Custom)
    .map((e) => `type ${e.type} ${JSON.stringify(e.data ?? null).slice(0, 300)}`);
}

const mediaSource = 7;
const mediaPlay = 0;
const mediaPause = 1;

/**
 * Removes the play and pause events the probe itself caused, bounded by event order
 * between `mediaFreezeTag` start and end markers, so a replay that later learns to
 * play video cannot match a frozen frame only because the probe paused it.
 */
export function withoutProbeMedia(
  capture: Pick<Capture, "recording">,
): { docs: ReplayDocument[]; pauses: number; plays: number } {
  let pauses = 0;
  let plays = 0;
  const recordingTruncated = Boolean(capture.recording.truncated);
  const docs = capture.recording.documents.map((doc) => {
    const windows: Array<{ startIndex: number; endIndex: number }> = [];
    const openStarts = new Map<string, number>();
    for (const [eventIndex, event] of doc.events.entries()) {
      if (event.type !== EventType.Custom || !isRecord(event.data)) continue;
      if (event.data.tag !== mediaFreezeTag) continue;
      const marker = parse(mediaFreezeMarkerSchema, event.data.payload, "media-freeze marker");
      if (marker.phase === "start") {
        openStarts.set(marker.id, eventIndex);
      } else {
        const startIndex = openStarts.get(marker.id);
        if (startIndex !== undefined) {
          windows.push({ startIndex, endIndex: eventIndex });
          openStarts.delete(marker.id);
        }
      }
    }
    if (recordingTruncated || doc.truncated) {
      for (const startIndex of openStarts.values()) {
        windows.push({ startIndex, endIndex: doc.events.length });
      }
    }
    return {
      ...doc,
      events: doc.events.filter((event, eventIndex) => {
        if (event.type !== EventType.IncrementalSnapshot || !isRecord(event.data)) return true;
        if (event.data.source !== mediaSource) return true;
        const type = event.data.type;
        if (type !== mediaPlay && type !== mediaPause) return true;
        if (!windows.some((w) => eventIndex > w.startIndex && eventIndex < w.endIndex)) {
          return true;
        }
        if (type === mediaPause) pauses++;
        else plays++;
        return false;
      }),
    };
  });
  return { docs, pauses, plays };
}

/** Evaluates `freeze-hook-events` controls for probes that ran a page-level `fidelityFreeze` hook. */
export function evaluateFreezeHookControls(
  docs: readonly ReplayDocument[],
  shots: ReadonlyArray<{ id: string; seek: { freezeHook: boolean } }>,
  probes: ReadonlyMap<string, ProbeEvent>,
  seeks: ReadonlyMap<string, { documentIndex: number; eventIndex: number }>,
): Array<{ name: string; ok: boolean; detail: string }> {
  const freezes = markerIndexById(docs, freezeTag, freezeMarkerSchema, "freeze marker");
  const out: Array<{ name: string; ok: boolean; detail: string }> = [];
  for (const shot of shots) {
    if (!shot.seek.freezeHook) continue;
    const marker = probes.get(shot.id);
    if (!marker) continue;
    const freeze = freezes.get(shot.id);
    const seek = seeks.get(shot.id);
    const endIndex =
      seek && seek.documentIndex === marker.documentIndex ? seek.eventIndex : marker.eventIndex;
    if (!freeze || freeze.documentIndex !== marker.documentIndex || freeze.eventIndex > endIndex) {
      out.push({
        name: "freeze-hook-events",
        ok: false,
        detail: `${shot.id}: freeze marker ${freeze ? `in document ${freeze.documentIndex} at ${freeze.eventIndex}` : "missing"}; expected before index ${endIndex} in document ${marker.documentIndex}`,
      });
      continue;
    }
    const described = nonCustomEventsBetween(docs[marker.documentIndex], freeze.eventIndex, endIndex);
    out.push({
      name: "freeze-hook-events",
      ok: true,
      detail: `${shot.id}: freeze hook recorded ${described.length} event(s) before seek${described.length ? `: ${described.join("; ")}` : ""}`,
    });
  }
  return out;
}

/**
 * Per cell and DPR: every row with the set of kinds it showed across the runs given and its
 * highest value, and the cell verdict. A row is unstable when it showed more than one kind,
 * that is when its kind differs between runs or its values lie on both sides of the limit;
 * identical values near the limit stay one kind. On a page and DPR where the recorder
 * reported truncation in any run, every probe row also gets `truncated`, because a faster
 * host hits the cap earlier. The verdict ignores blur rows; it is `pass` only when every
 * other row is ok (or n/a) in every run. A row missing from some runs is a problem.
 */
export function observe(runs: Run[], problems: string[]): Observed {
  const cells: Observed = new Map();
  for (const page of corpus) {
    for (const cell of page.cells) {
      const perDpr = new Map<DprKey, CellBaseline>();
      for (const dpr of dprs) {
        const cut = runs.some((run) => run.truncated.has(`${page.name}/${dprKey(dpr)}`));
        const mine = runs.map((run) =>
          run.rows.filter((r) => r.page === page.name && r.cell === cell.name && r.dpr === dpr),
        );
        const keys = new Set(mine.flat().map(rowKey));
        const merged: Record<string, RowBaseline> = {};
        for (const key of [...keys].sort()) {
          const found = mine.flatMap((rows) => rows.filter((r) => rowKey(r) === key));
          if (found.length !== runs.length) {
            problems.push(
              `${cellKey(page.name, cell.name)} dpr${dpr} ${key}: measured in ${found.length} of ${runs.length} runs`,
            );
          }
          const kinds = new Set(found.map((r) => r.kind));
          // An unsettled frame is never a baseline kind: it fails check and update runs alike.
          const unsettled = found.find((r) => r.kind === "unsettled");
          if (unsettled) {
            problems.push(
              `${cellKey(page.name, cell.name)} dpr${dpr} ${key}: unsettled frame (${unsettled.reason})`,
            );
          }
          if (cut && !key.endsWith("/stream") && !kinds.has("n/a")) kinds.add("truncated");
          const values = found.flatMap((r) => (r.value !== null ? [r.value] : []));
          merged[key] = {
            kinds: [...kinds].sort(),
            value: values.length ? Math.max(...values) : null,
          };
        }
        const verdictRows = Object.entries(merged).filter(([key]) => !key.endsWith("/blur"));
        const failing = verdictRows.filter(
          ([, r]) => !sameKinds(r, "ok") && !sameKinds(r, "n/a"),
        );
        const lags = mine
          .flat()
          .flatMap((r) =>
            r.kind === "ok" && r.metric === "pixels" && r.lagMs !== null ? [r.lagMs] : [],
          );
        const first = failing[0];
        const firstRow = first
          ? mine.flat().find((r) => rowKey(r) === first[0] && r.kind !== "ok")
          : undefined;
        perDpr.set(dprKey(dpr), {
          verdict: !applies(cell, dpr)
            ? "n/a"
            : verdictRows.length && !failing.length
              ? "pass"
              : "known-gap",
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
export function observePages(runs: Run[], problems: string[]): Thresholds["pages"] {
  const out: Thresholds["pages"] = {};
  for (const page of corpus) {
    const perDpr = (dpr: number): PageBaseline => {
      const found = runs.flatMap((run) => {
        const recording = run.recordings.get(`${page.name}/${dprKey(dpr)}`);
        return recording ? [recording] : [];
      });
      if (found.length !== runs.length) {
        problems.push(`${page.name} dpr${dpr}: recorded in ${found.length} of ${runs.length} runs`);
      }
      const cuts = found.flatMap((r) => (r.cutAt === null ? [] : [r.cutAt]));
      return {
        earliestCut: cuts.length ? Math.min(...cuts) : null,
        bytes: Math.max(0, ...found.map((r) => r.bytes)),
      };
    };
    out[page.name] = { dpr1: perDpr(1), dpr2: perDpr(2) };
  }
  return out;
}

/**
 * Holds each recording to its baseline. A capture the cap cuts off more than one probe
 * earlier than the earliest cut of any baseline run (and never before probe index 1 when
 * the baseline measured at least one probe), or one that records more than `bytesTolerance`
 * above the largest baseline run, means the recorder now spends more bytes on the same
 * page. Without this, a cut probe's rows read `truncated` and pass.
 */
export function compareRecordings(
  pages: Thresholds["pages"],
  thresholds: Thresholds,
): string[] {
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
        const allowed =
          want.earliestCut === null
            ? null
            : want.earliestCut === 0
              ? 0
              : Math.max(1, want.earliestCut - 1);
        if (allowed === null || got.earliestCut < allowed) {
          failures.push(
            `${name} ${dpr}: recorder cap cut probe index ${got.earliestCut}; baseline runs ${want.earliestCut === null ? "were never cut" : `cut no earlier than index ${want.earliestCut}`} (one probe of margin${want.earliestCut === 0 ? "" : ", never before index 1"})`,
          );
        }
      }
      const bound = Math.round(want.bytes * (1 + bytesTolerance));
      if (got.bytes > bound) {
        failures.push(
          `${name} ${dpr}: recorded ${got.bytes} bytes, above ${bound} (baseline ${want.bytes} + ${bytesTolerance * 100}%)`,
        );
      }
    }
  }
  return failures;
}

/** Compares one run with the stored baseline, row by row. */
export function compareWithBaseline(observed: Observed, thresholds: Thresholds): string[] {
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
    if (expected.class !== cell.class) {
      failures.push(`${key}: class ${cell.class}, thresholds say ${expected.class}`);
    }
    const temporal = cell.class === "temporal";
    for (const [dpr, result] of cell.perDpr) {
      const want = expected[dpr];
      for (const rowName of Object.keys(want.rows)) {
        if (!result.rows[rowName]) {
          failures.push(`${key} ${dpr} ${rowName}: row in thresholds.json was not measured`);
        }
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
        if (temporal && failedOnly && unseen.length && unseen.every((kind) => kind === "ok")) {
          continue;
        }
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
        if (!got.kinds.some((kind) => measuredKinds.includes(kind)) || got.value === null) {
          continue;
        }
        const metric = rowName.endsWith("/cursor")
          ? "cursor"
          : rowName.endsWith("/blur")
            ? "blur"
            : "pixels";
        // Deterministic temporal rows are held to their own baseline value. Only rows that
        // showed more than one kind across baseline runs, or cells marked `realTime` (such as
        // `media/video-vp9`), keep the cell's highest baseline value for that metric.
        const ceiling =
          temporal && (base.kinds.length > 1 || realTimeCells.has(key))
            ? Math.max(
                ...Object.entries(want.rows).flatMap(([name, r]) =>
                  name.endsWith(`/${metric}`) && r.value !== null ? [r.value] : [],
                ),
              )
            : base.value;
        if (ceiling !== null && Number.isFinite(ceiling) && got.value > ratchetBound(ceiling, metric)) {
          failures.push(
            `${where}: rose from ${ceiling} to ${got.value} (bound ${ratchetBound(ceiling, metric).toFixed(5)})`,
          );
        }
      }
      // A gap→pass gain is reported above, per row: a row that never passed in the baseline
      // runs and now passes reads "known gap now passes". In a temporal cell a row that only
      // ever failed with a measurement is skipped there, and the gain counts once the whole
      // cell passes. A cell with a row that passed in some baseline run and failed in another
      // can pass by chance, so it is not reported.
      const byChance = Object.entries(want.rows).some(
        ([name, r]) => !name.endsWith("/blur") && r.kinds.length > 1 && r.kinds.includes("ok"),
      );
      if (temporal && want.verdict === "known-gap" && result.verdict === "pass" && !byChance) {
        failures.push(
          `${key} ${dpr}: known gap now passes; rerun with FIDELITY_UPDATE=1 to keep the gain`,
        );
      }
      const lag = result.maxLagMs;
      // Lag is held only where the cell passes; in a known-gap cell an ok row is chance.
      if (
        want.verdict === "pass" &&
        lag !== null &&
        want.maxLagMs !== null &&
        lag > want.maxLagMs + lagToleranceMs
      ) {
        failures.push(
          `${key} ${dpr}: replay lag rose from ${want.maxLagMs} ms to ${lag} ms (tolerance ${lagToleranceMs} ms)`,
        );
      }
    }
  }
  return failures;
}

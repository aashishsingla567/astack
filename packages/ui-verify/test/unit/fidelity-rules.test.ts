import { test } from "bun:test";
import assert from "node:assert/strict";
import type { ReplayDocument } from "../../src/schemas.ts";
import {
  freezeMarkerSchema,
  freezeTag,
  mediaFreezeTag,
  probeTag,
  seekMarkerSchema,
  seekTag,
} from "../fidelity/capture.ts";
import {
  compareRecordings,
  compareWithBaseline,
  evaluateFreezeHookControls,
  markerIndexById,
  nonCustomEventsBetween,
  probeEvents,
  withoutProbeMedia,
  type CellBaseline,
  type Observed,
  type Thresholds,
} from "../fidelity/rules.ts";

function makeThresholds(): Thresholds {
  return {
    version: 4,
    pages: {
      stream: {
        dpr1: { earliestCut: 1, bytes: 1_900_000 },
        dpr2: { earliestCut: 3, bytes: 1_900_000 },
      },
      motion: {
        dpr1: { earliestCut: null, bytes: 50_000 },
        dpr2: { earliestCut: null, bytes: 50_000 },
      },
    },
    cells: {
      "motion/css-transition": {
        class: "temporal",
        dpr1: {
          verdict: "known-gap",
          reason: "2/2 rows fail",
          maxLagMs: null,
          rows: {
            "p1/pixels": { kinds: ["diff"], value: 0.21651 },
            "p4/pixels": { kinds: ["diff"], value: 0.03093 },
          },
        },
        dpr2: { verdict: "n/a", reason: "unused", maxLagMs: null, rows: {} },
      },
      "motion/unstable": {
        class: "temporal",
        dpr1: {
          verdict: "known-gap",
          reason: "unstable",
          maxLagMs: null,
          rows: {
            "p1/pixels": { kinds: ["diff"], value: 0.3 },
            "p2/pixels": { kinds: ["diff", "ok"], value: 0.02 },
          },
        },
        dpr2: { verdict: "n/a", reason: "unused", maxLagMs: null, rows: {} },
      },
      "media/video-vp9": {
        class: "temporal",
        dpr1: {
          verdict: "known-gap",
          reason: "real-time video",
          maxLagMs: null,
          rows: {
            "p1/pixels": { kinds: ["diff"], value: 0.9 },
            "p2/pixels": { kinds: ["diff"], value: 0.5 },
          },
        },
        dpr2: { verdict: "n/a", reason: "unused", maxLagMs: null, rows: {} },
      },
    },
  };
}

test("compareRecordings fails a cut at probe index 0 when the baseline cut at index 1", () => {
  const thresholds = makeThresholds();

  const cutBeforeFirst = compareRecordings(
    {
      stream: {
        dpr1: { earliestCut: 0, bytes: 1_900_000 },
        dpr2: { earliestCut: 2, bytes: 1_900_000 },
      },
      motion: {
        dpr1: { earliestCut: null, bytes: 40_000 },
        dpr2: { earliestCut: null, bytes: 40_000 },
      },
    },
    thresholds,
  );
  assert.equal(cutBeforeFirst.length, 1);
  assert.match(cutBeforeFirst[0] ?? "", /stream dpr1: recorder cap cut probe index 0/);

  const allowedMargin = compareRecordings(
    {
      stream: {
        dpr1: { earliestCut: 1, bytes: 1_900_000 },
        dpr2: { earliestCut: 2, bytes: 1_900_000 },
      },
      motion: {
        dpr1: { earliestCut: null, bytes: 40_000 },
        dpr2: { earliestCut: null, bytes: 40_000 },
      },
    },
    thresholds,
  );
  assert.deepEqual(allowedMargin, []);
});

test("compareRecordings allows a cut at probe index 0 when the baseline itself cut at index 0", () => {
  const base = makeThresholds();
  const thresholds: Thresholds = {
    ...base,
    pages: {
      ...base.pages,
      stream: {
        dpr1: { earliestCut: 0, bytes: 1_900_000 },
        dpr2: { earliestCut: 3, bytes: 1_900_000 },
      },
    },
  };

  const failures = compareRecordings(
    {
      stream: {
        dpr1: { earliestCut: 0, bytes: 1_900_000 },
        dpr2: { earliestCut: 2, bytes: 1_900_000 },
      },
      motion: {
        dpr1: { earliestCut: null, bytes: 40_000 },
        dpr2: { earliestCut: null, bytes: 40_000 },
      },
    },
    thresholds,
  );
  assert.deepEqual(failures, []);
});

test("freeze-hook-events separates hook mutations from animation-seek-records-nothing", () => {
  const doc: ReplayDocument = {
    documentId: "doc-charts",
    events: [
      { type: 4, timestamp: 100, data: { href: "http://fixture.test/", width: 960, height: 720 } },
      { type: 2, timestamp: 110, data: {} },
      { type: 5, timestamp: 200, data: { tag: freezeTag, payload: { id: "p1" } } },
      {
        type: 3,
        timestamp: 201,
        data: { source: 0, attributes: [{ id: 12, attributes: { transform: "matrix(1,0,0,1,0,0)" } }] },
      },
      { type: 5, timestamp: 202, data: { tag: seekTag, payload: { id: "p1" } } },
      {
        type: 5,
        timestamp: 203,
        data: { tag: probeTag, payload: { id: "p1", dpr: 1, viewport: { width: 960, height: 720 } } },
      },
    ],
  };

  const docs = [doc];
  const probes = probeEvents(docs);
  const seeks = markerIndexById(docs, seekTag, seekMarkerSchema, "seek marker");
  const freezes = markerIndexById(docs, freezeTag, freezeMarkerSchema, "freeze marker");

  const freezeControls = evaluateFreezeHookControls(
    docs,
    [{ id: "p1", seek: { freezeHook: true } }],
    probes,
    seeks,
  );
  assert.equal(freezeControls.length, 1);
  assert.equal(freezeControls[0]?.ok, true);
  assert.match(freezeControls[0]?.detail ?? "", /freeze hook recorded 1 event\(s\) before seek/);

  const probe = probes.get("p1");
  const seek = seeks.get("p1");
  assert.ok(probe && seek);
  assert.deepEqual(nonCustomEventsBetween(doc, seek.eventIndex, probe.eventIndex), []);
  assert.ok((freezes.get("p1")?.eventIndex ?? 999) < seek.eventIndex);

  const missingDocs: ReplayDocument[] = [
    {
      documentId: "doc-missing",
      events: doc.events.filter(
        (e) =>
          !(e.type === 5 && typeof e.data === "object" && e.data !== null && "tag" in e.data && e.data.tag === freezeTag),
      ),
    },
  ];
  const missingFreezeControls = evaluateFreezeHookControls(
    missingDocs,
    [{ id: "p1", seek: { freezeHook: true } }],
    probeEvents(missingDocs),
    markerIndexById(missingDocs, seekTag, seekMarkerSchema, "seek marker"),
  );
  assert.equal(missingFreezeControls[0]?.ok, false);
});

test("deterministic temporal rows use their own baseline while unstable and video-vp9 keep cell ceiling", () => {
  const thresholds = makeThresholds();
  const makeCell = (rows: Record<string, { kinds: Array<"ok" | "diff">; value: number }>): {
    class: "temporal";
    perDpr: Map<"dpr1" | "dpr2", CellBaseline>;
  } => ({
    class: "temporal",
    perDpr: new Map<"dpr1" | "dpr2", CellBaseline>([
      ["dpr1", { verdict: "known-gap", reason: "diff", maxLagMs: null, rows }],
      ["dpr2", { verdict: "n/a", reason: "unused", maxLagMs: null, rows: {} }],
    ]),
  });

  const observed: Observed = new Map([
    [
      "motion/css-transition",
      makeCell({
        "p1/pixels": { kinds: ["diff"], value: 0.21651 },
        // Own bound is 0.03093 + max(0.005, 0.03093*0.25) = 0.03866.
        // Held to its own bound 0.03866, not the cell's 0.21651.
        "p4/pixels": { kinds: ["diff"], value: 0.05 },
      }),
    ],
    [
      "motion/unstable",
      makeCell({
        "p1/pixels": { kinds: ["diff"], value: 0.3 },
        // p2 had multiple kinds in baseline, so it keeps the 0.3 cell ceiling.
        "p2/pixels": { kinds: ["diff"], value: 0.25 },
      }),
    ],
    [
      "media/video-vp9",
      makeCell({
        "p1/pixels": { kinds: ["diff"], value: 0.89 },
        // media/video-vp9 keeps the 0.9 cell ceiling even though p2 was 0.5.
        "p2/pixels": { kinds: ["diff"], value: 0.85 },
      }),
    ],
  ]);

  const failures = compareWithBaseline(observed, thresholds);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? "", /^motion\/css-transition dpr1 p4\/pixels: rose from 0\.03093 to 0\.05/);
});

test("media-freeze window strips only probe pause/play events by event order regardless of timestamps", () => {
  // Timestamps are intentionally reversed/skewed relative to Node wall clock to prove
  // filtering uses marker order rather than wall-clock timestamps.
  const autoplay = { type: 3, timestamp: 9_999_999, data: { source: 7, type: 0, id: 6 } };
  const probePause = { type: 3, timestamp: 100, data: { source: 7, type: 1, id: 6 } };
  const probePlay = { type: 3, timestamp: 9_999_999, data: { source: 7, type: 0, id: 6 } };
  const laterPlay = { type: 3, timestamp: 200, data: { source: 7, type: 0, id: 6 } };

  const cleaned = withoutProbeMedia({
    recording: {
      version: 1,
      provider: "rrweb",
      documents: [
        {
          documentId: "doc-media",
          events: [
            { type: 4, timestamp: 1000, data: { href: "http://fixture.test/", width: 960, height: 720 } },
            { type: 2, timestamp: 1010, data: {} },
            autoplay,
            { type: 5, timestamp: 50, data: { tag: mediaFreezeTag, payload: { id: "p1", phase: "start" } } },
            probePause,
            { type: 5, timestamp: 60, data: { tag: probeTag, payload: { id: "p1", dpr: 1, viewport: { width: 960, height: 720 } } } },
            probePlay,
            { type: 5, timestamp: 70, data: { tag: mediaFreezeTag, payload: { id: "p1", phase: "end" } } },
            laterPlay,
          ],
        },
      ],
    },
  });

  assert.equal(cleaned.pauses, 1);
  assert.equal(cleaned.plays, 1);
  const events = cleaned.docs[0]?.events ?? [];
  assert.ok(events.includes(autoplay));
  assert.ok(events.includes(laterPlay));
  assert.equal(events.includes(probePause), false);
  assert.equal(events.includes(probePlay), false);

  // Truncated capture during freeze still removes the probe pause before the end marker arrived.
  const truncated = withoutProbeMedia({
    recording: {
      version: 1,
      provider: "rrweb",
      truncated: true,
      documents: [
        {
          documentId: "doc-trunc",
          truncated: true,
          events: [
            { type: 5, timestamp: 50, data: { tag: mediaFreezeTag, payload: { id: "p1", phase: "start" } } },
            probePause,
          ],
        },
      ],
    },
  });
  assert.equal(truncated.pauses, 1);
  assert.equal(truncated.plays, 0);
  assert.equal(truncated.docs[0]?.events.length, 1);
});

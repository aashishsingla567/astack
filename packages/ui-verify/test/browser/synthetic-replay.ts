import type { Recording, ReplayDocument, RrwebEvent } from "../../src/schemas.ts";

export interface SnapshotDocumentOptions {
  documentId?: string;
  url?: string;
  width?: number;
  height?: number;
  bodyAttributes?: Record<string, string>;
  extraEvents?: RrwebEvent[];
}

/** Builds a minimal valid rrweb document with a Meta event, FullSnapshot, and optional trailing events. */
export function snapshotDocument(
  start: number,
  bodyChildren: unknown[],
  options: SnapshotDocumentOptions = {},
): ReplayDocument {
  const url = options.url ?? "http://fixture.test/";
  const width = options.width ?? 640;
  const height = options.height ?? 400;
  return {
    documentId: options.documentId ?? "doc-1",
    url,
    events: [
      { type: 4, timestamp: start, data: { href: url, width, height } },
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
                    attributes: options.bodyAttributes ?? {},
                    childNodes: bodyChildren,
                  },
                ],
              },
            ],
          },
          initialOffset: { left: 0, top: 0 },
        },
      },
      ...(options.extraEvents ?? []),
    ],
  };
}

// A hand-built rrweb recording: a page whose paragraph text changes at each step, with a
// click at the start of every step. `gaps` are the idle ms before each later step.
const text = (timestamp: number, value: string): RrwebEvent => ({
  type: 3,
  timestamp,
  data: { source: 0, texts: [{ id: 7, value }], attributes: [], removes: [], adds: [] },
});
const click = (timestamp: number): RrwebEvent => ({
  type: 3,
  timestamp,
  data: { source: 2, type: 2, id: 6, x: 10, y: 10 },
});
export function syntheticRecording(gaps: number[] = [300, 5000, 300]): Recording {
  const start = 1_000_000;
  const extraEvents: RrwebEvent[] = [];
  let at = start + 100;
  for (const [step, gap] of [0, ...gaps].entries()) {
    at += gap;
    extraEvents.push(click(at), text(at + 50, `step ${step + 1}`));
  }
  extraEvents.push({
    type: 5,
    timestamp: at + 100,
    data: { tag: "ui-verify", payload: { kind: "end" } },
  });
  return {
    version: 1,
    provider: "rrweb",
    recorderVersion: "2.2.0",
    runId: "run-one",
    caseId: "CASE-1",
    source: "automated",
    documents: [
      snapshotDocument(
        start,
        [
          {
            type: 2,
            id: 6,
            tagName: "p",
            attributes: { style: "font:48px sans-serif" },
            childNodes: [{ type: 3, id: 7, textContent: "step 0" }],
          },
        ],
        { documentId: "document-one", extraEvents },
      ),
    ],
  };
}

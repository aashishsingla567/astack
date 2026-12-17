import type { Recording, RrwebEvent } from "../../src/schemas.ts";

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
  const events: RrwebEvent[] = [
    { type: 4, timestamp: start, data: { href: "http://fixture.test/", width: 640, height: 400 } },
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
                      childNodes: [{ type: 3, id: 7, textContent: "step 0" }],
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
  let at = start + 100;
  for (const [step, gap] of [0, ...gaps].entries()) {
    at += gap;
    events.push(click(at), text(at + 50, `step ${step + 1}`));
  }
  events.push({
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
    documents: [{ documentId: "document-one", url: "http://fixture.test/", events }],
  };
}

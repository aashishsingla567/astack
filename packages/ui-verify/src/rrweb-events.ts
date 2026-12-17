// Readers for the rrweb event shapes ui-verify depends on. rrweb event `data` is kept
// as unknown in recordings; these checks narrow it where a field is read.
import {
  literal,
  number,
  object,
  optional,
  string,
  union,
  unknownValue,
  type Infer,
} from "./schema.ts";
import type { RrwebEvent } from "./types.ts";

export const EventType = { FullSnapshot: 2, IncrementalSnapshot: 3, Meta: 4, Custom: 5 } as const;

const markerData = object({ tag: literal("ui-verify"), payload: unknownValue });
export type MarkerEvent = RrwebEvent & { data: Infer<typeof markerData> };

/** A custom event written by the ui-verify recorder. */
export const isMarker = (event: RrwebEvent): event is MarkerEvent =>
  event.type === EventType.Custom && markerData.is(event.data);

const kindPayload = object({ kind: string });
export const markerKind = (event: RrwebEvent): string | undefined =>
  isMarker(event) && kindPayload.is(event.data.payload) ? event.data.payload.kind : undefined;

export const actionPayload = union(
  object({ kind: literal("navigation"), url: optional(unknownValue) }),
  object({ kind: literal("click"), target: optional(unknownValue) }),
  object({
    kind: literal("input"),
    target: optional(unknownValue),
    value: optional(unknownValue),
  }),
  object({ kind: literal("submit"), target: optional(unknownValue) }),
  object({ kind: literal("error"), message: optional(unknownValue) }),
  object({
    kind: literal("http-error"),
    url: optional(unknownValue),
    status: optional(unknownValue),
  }),
);
export type ActionPayload = Infer<typeof actionPayload>;

export const statePayload = object({
  kind: literal("state"),
  text: string,
  bounded: optional(unknownValue),
});

const viewport = object({ width: number, height: number });
/** The recorded viewport from the first Meta event carrying dimensions, if any. */
export function recordedViewport(
  events: RrwebEvent[],
): { width: number; height: number } | undefined {
  for (const event of events) {
    if (event.type === EventType.Meta && viewport.is(event.data)) {
      return event.data;
    }
  }
  return undefined;
}

const incremental = object({ source: number });
/** rrweb's definition of user input: incremental mouse, scroll, resize and input events (sources 1–5). */
export function isUserInteraction(event: RrwebEvent): boolean {
  if (event.type !== EventType.IncrementalSnapshot || !incremental.is(event.data)) return false;
  return event.data.source > 0 && event.data.source <= 5;
}

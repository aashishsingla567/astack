// Readers for the rrweb event shapes ui-verify depends on. rrweb event `data` is kept
// as unknown in recordings; these checks narrow it where a field is read.
import {
  actionPayloadSchema,
  incrementalSourceSchema,
  markerDataSchema,
  markerKindSchema,
  metaViewportSchema,
  statePayloadSchema,
  type ActionPayload,
  type MarkerData,
  type RrwebEvent,
} from "./schemas.ts";

export { actionPayloadSchema as actionPayload, statePayloadSchema as statePayload, type ActionPayload };

export const EventType = { FullSnapshot: 2, IncrementalSnapshot: 3, Meta: 4, Custom: 5 } as const;

export type MarkerEvent = RrwebEvent & { data: MarkerData };

/** A custom event written by the ui-verify recorder. */
export const isMarker = (event: RrwebEvent): event is MarkerEvent =>
  event.type === EventType.Custom && markerDataSchema.safeParse(event.data).success;

export const markerKind = (event: RrwebEvent): string | undefined => {
  if (!isMarker(event)) return undefined;
  const parsed = markerKindSchema.safeParse(event.data.payload);
  return parsed.success ? parsed.data.kind : undefined;
};

/** The recorded viewport from the first Meta event carrying dimensions, if any. */
export function recordedViewport(
  events: RrwebEvent[],
): { width: number; height: number } | undefined {
  for (const event of events) {
    if (event.type === EventType.Meta) {
      const parsed = metaViewportSchema.safeParse(event.data);
      if (parsed.success) return parsed.data;
    }
  }
  return undefined;
}

/** rrweb's definition of user input: incremental mouse, scroll, resize and input events (sources 1–5). */
export function isUserInteraction(event: RrwebEvent): boolean {
  if (event.type !== EventType.IncrementalSnapshot) return false;
  const parsed = incrementalSourceSchema.safeParse(event.data);
  if (!parsed.success) return false;
  return parsed.data.source > 0 && parsed.data.source <= 5;
}

import { isUserInteraction } from "./rrweb-events.ts";
import type { RrwebEvent } from "./schemas.ts";

// rrweb's own threshold is 10s. ui-verify recordings are page loads and short waits
// (typically 1–10s) between scripted actions, so anything idle for more than 1.5s is skipped.
export const inactivePeriodThreshold = 1500;
// A skipped stretch is traversed in about this long, however long it was. rrweb alone
// would play a 3s gap at 1× because it fast-forwards by round(gap / 5s).
export const skipPlayMs = 500;

export type Span = readonly [start: number, end: number];

// Idle stretches as [start, end] offsets in ms from `from`, ending at the next user interaction.
// Like rrweb, the stretch after the last interaction is not skipped.
export function inactiveSpans(
  events: RrwebEvent[],
  { from = 0, threshold = inactivePeriodThreshold } = {},
): Span[] {
  const start = Math.min(...events.map((e) => e.timestamp));
  const times = [from, ...events.filter(isUserInteraction).map((e) => e.timestamp - start)]
    .filter((t) => t >= from)
    .sort((a, b) => a - b);
  const spans: Span[] = [];
  let previous = from;
  for (const time of times.slice(1)) {
    if (time - previous > threshold) spans.push([previous, time]);
    previous = time;
  }
  return spans;
}

// Replay offsets (ms) to render, one per output frame. Active time advances at 1×; each
// idle stretch is sampled evenly over `skipPlayMs` of output so loading states stay visible.
// Pure and clock-free, so the same recording always yields the same frames.
export function frameOffsets(
  events: RrwebEvent[],
  {
    from = 0,
    to,
    fps = 10,
    threshold = inactivePeriodThreshold,
    skipMs = skipPlayMs,
  }: { from?: number; to: number; fps?: number; threshold?: number; skipMs?: number },
) {
  const spans = inactiveSpans(events, { from, threshold });
  const step = 1000 / fps;
  const offsets = [from];
  let at = from;
  while (at < to) {
    const span = spans.find(([a, b]) => at >= a && at < b);
    if (span) at = Math.min(span[1], at + (step * (span[1] - span[0])) / skipMs);
    else at = Math.min(to, at + step, spans.find(([a]) => a > at)?.[0] ?? to);
    offsets.push(Math.round(at));
  }
  return offsets;
}

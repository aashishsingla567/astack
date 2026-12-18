import {
  array,
  check,
  nonNegativeInteger,
  optional,
  parse,
  positiveInteger,
  strictObject,
  type Infer,
} from "../schema.ts";

const text = check<string>((v, at) =>
  typeof v === "string" && v.trim() !== "" ? null : `${at}: expected non-empty text`,
);
const cueId = check<string>((v, at) =>
  typeof v === "string" && /^[a-z0-9][a-z0-9-]*$/.test(v)
    ? null
    : `${at}: expected a lowercase id using letters, digits and hyphens`,
);

const pacingSchema = strictObject({
  leadMs: optional(nonNegativeInteger),
  tailMs: optional(nonNegativeInteger),
  minCueMs: optional(nonNegativeInteger),
  wpm: optional(positiveInteger),
});
const cueSchema = strictObject({
  id: cueId,
  step: text,
  say: text,
  caption: optional(text),
  holdMs: optional(nonNegativeInteger),
});
const scriptSchema = strictObject({
  title: text,
  cues: array(cueSchema, { max: 60 }),
  pacing: optional(pacingSchema),
});

export type Cue = Infer<typeof cueSchema>;
export interface Pacing {
  leadMs: number;
  tailMs: number;
  minCueMs: number;
  wpm: number;
}
export interface Script {
  title: string;
  cues: Cue[];
  pacing: Pacing;
}

export const DEFAULT_PACING: Pacing = { leadMs: 400, tailMs: 400, minCueMs: 1500, wpm: 150 };

/** Validates script.json. Unknown keys, empty cue lists and duplicate cue IDs are rejected. */
export function parseScript(raw: unknown): Script {
  const file = parse(scriptSchema, raw, "script.json");
  if (file.cues.length === 0) throw new Error("script.json needs at least one cue");
  const ids = new Set<string>();
  for (const cue of file.cues) {
    if (ids.has(cue.id)) throw new Error(`Duplicate cue id: ${cue.id}`);
    ids.add(cue.id);
  }
  const pacing: Partial<Pacing> = file.pacing ?? {};
  return {
    title: file.title,
    cues: file.cues,
    pacing: {
      leadMs: pacing.leadMs ?? DEFAULT_PACING.leadMs,
      tailMs: pacing.tailMs ?? DEFAULT_PACING.tailMs,
      minCueMs: pacing.minCueMs ?? DEFAULT_PACING.minCueMs,
      wpm: pacing.wpm ?? DEFAULT_PACING.wpm,
    },
  };
}

/** File-name slug for the output folder and MP4. */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  if (!slug) throw new Error("script.json title needs at least one letter or digit");
  return slug;
}

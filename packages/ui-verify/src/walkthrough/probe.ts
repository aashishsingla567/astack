import path from "node:path";
import { command } from "../core.ts";
import {
  array,
  number,
  object,
  optional,
  parse,
  parseJSONText,
  string,
  type Infer,
} from "../schema.ts";

const streamSchema = object({
  codec_type: string,
  codec_name: string,
  width: optional(number),
  height: optional(number),
  pix_fmt: optional(string),
  avg_frame_rate: optional(string),
  duration: optional(string),
});
const probeSchema = object({
  format: object({ duration: optional(string) }),
  streams: array(streamSchema),
});

export type ProbeStream = Infer<typeof streamSchema>;
export interface Probe {
  durationMs: number;
  streams: ProbeStream[];
}

/** Reads container and stream facts with ffprobe. Durations come from the file, not from mtimes. */
export async function probe(file: string): Promise<Probe> {
  const res = await command([
    "ffprobe",
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    file,
  ]);
  const body = parse(probeSchema, parseJSONText(res.stdout), `ffprobe output for ${path.basename(file)}`);
  const seconds = Number(body.format.duration);
  if (!(seconds > 0)) throw new Error(`ffprobe reported no duration for ${path.basename(file)}`);
  return { durationMs: Math.round(seconds * 1000), streams: body.streams };
}

/** Duration of one stream in milliseconds; throws when ffprobe did not report it. */
export function streamMs(stream: ProbeStream | undefined): number {
  const seconds = Number(stream?.duration);
  if (!(seconds > 0)) throw new Error("ffprobe reported no stream duration");
  return Math.round(seconds * 1000);
}

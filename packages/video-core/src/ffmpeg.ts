import path from "node:path";
import { command } from "automation-core/runtime";
import {
  array,
  number,
  object,
  optional,
  parse,
  parseJSONText,
  string,
  type Infer,
} from "automation-core/schema";

/** Scales and pads frames to one even-sized, constant-rate yuv420p layout. */
export function normalizeFilter(width: number, height: number, fps: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS`;
}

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
  durationSeconds: number;
  durationMs: number;
  streams: ProbeStream[];
}

/** Reads container and stream facts with ffprobe. Durations come from the file, not from mtimes. */
export async function probe(file: string): Promise<Probe> {
  const res = await command([
    "ffprobe", "-v", "error", "-of", "json", "-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,duration", file,
  ]);
  const body = parse(probeSchema, parseJSONText(res.stdout), `ffprobe output for ${path.basename(file)}`);
  const seconds = Number(body.format.duration);
  if (!(seconds > 0)) throw new Error(`ffprobe reported no duration for ${path.basename(file)}`);
  return { durationSeconds: seconds, durationMs: Math.round(seconds * 1000), streams: body.streams };
}

/** Duration of one stream in milliseconds; throws when ffprobe did not report it. */
export function streamMs(stream: ProbeStream | undefined): number {
  const seconds = Number(stream?.duration);
  if (!(seconds > 0)) throw new Error("ffprobe reported no stream duration");
  return Math.round(seconds * 1000);
}

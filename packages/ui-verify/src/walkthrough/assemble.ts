import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { command } from "../core.ts";
import { normalizeFilter } from "../encode.ts";
import { object, parse, parseJSONText, string } from "../schema.ts";
import type { Edl } from "./edl.ts";
import type { Canvas } from "./theme.ts";
import type { Voiced } from "./voice.ts";

const sec = (ms: number) => (ms / 1000).toFixed(3);
const LOUDNESS = "I=-16:TP=-1.5:LRA=11";
const measureSchema = object({
  input_i: string,
  input_tp: string,
  input_lra: string,
  input_thresh: string,
  target_offset: string,
});

const ffmpeg = (args: string[]) =>
  command(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args]);

/** Places each cue's audio at its output offset and mixes the cues into one WAV. */
async function mixAudio(edl: Edl, voices: Map<string, Voiced>, work: string): Promise<string> {
  const inputs: string[] = [];
  const chains: string[] = [];
  const labels: string[] = [];
  for (const [k, entry] of edl.audio.entries()) {
    const file = voices.get(entry.cueId)?.file;
    if (!file) throw new Error(`No audio file for cue "${entry.cueId}"`);
    inputs.push("-i", file);
    chains.push(
      `[${k}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(entry.offsetMs)}:all=1[a${k}]`,
    );
    labels.push(`[a${k}]`);
  }
  const mix = path.join(work, "mix.wav");
  const amix = `amix=inputs=${labels.length}:normalize=0:duration=longest,apad[mix]`;
  await ffmpeg([
    ...inputs,
    "-filter_complex", `${chains.join(";")};${labels.join("")}${amix}`,
    "-map", "[mix]", "-t", sec(edl.durationMs),
    "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", mix,
  ]);
  return mix;
}

/** First pass of two-pass loudnorm: returns the measured options for the final encode. */
async function measureLoudness(mix: string): Promise<string> {
  const res = await command([
    "ffmpeg", "-hide_banner", "-nostats", "-i", mix,
    "-af", `loudnorm=${LOUDNESS}:print_format=json`, "-f", "null", "-",
  ]);
  const start = res.stderr.lastIndexOf("{");
  if (start < 0) throw new Error("loudnorm printed no measurement");
  const json = res.stderr.slice(start, res.stderr.lastIndexOf("}") + 1);
  const body = parse(measureSchema, parseJSONText(json), "loudnorm measurement");
  return `measured_I=${body.input_i}:measured_TP=${body.input_tp}:measured_LRA=${body.input_lra}:measured_thresh=${body.input_thresh}:offset=${body.target_offset}:linear=true`;
}

/**
 * One filter graph: resample to the output frame rate, trim each segment by whole frames, hold its
 * last frame, concatenate, then normalise. Frame counts keep every segment exactly on the EDL.
 */
function videoGraph(edl: Edl, canvas: Canvas): string {
  const n = edl.segments.length;
  const frames = (ms: number) => Math.round((ms * canvas.fps) / 1000);
  const parts = [
    `[0:v]fps=${canvas.fps},split=${n}${edl.segments.map((_, i) => `[s${i}]`).join("")}`,
  ];
  for (const [i, s] of edl.segments.entries()) {
    parts.push(
      `[s${i}]trim=start_frame=${frames(s.sourceInMs)}:end_frame=${frames(s.sourceOutMs)},setpts=PTS-STARTPTS,tpad=stop=${frames(s.holdMs)}:stop_mode=clone[v${i}]`,
    );
  }
  const joined = edl.segments.map((_, i) => `[v${i}]`).join("");
  const normal = normalizeFilter(canvas.width, canvas.height, canvas.fps);
  parts.push(`${joined}concat=n=${n}:v=1:a=0,${normal}[outv]`);
  return parts.join(";");
}

export interface AssembleInput {
  dir: string;
  outFile: string;
  canvas: Canvas;
  edl: Edl;
  voices: Map<string, Voiced>;
  /** FFMETADATA chapter text, muxed into the MP4 in the same encode. */
  chapters: string;
}

/** Builds the MP4 from the EDL in a single encode. Silent timing produces a video-only file. */
export async function assemble(input: AssembleInput): Promise<void> {
  const { dir, outFile, canvas, edl, voices, chapters } = input;
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-walkthrough-"));
  try {
    const mix = edl.audio.length > 0 ? await mixAudio(edl, voices, work) : null;
    const meta = path.join(work, "chapters.ffmeta");
    await fs.writeFile(meta, chapters);
    const inputs = [
      "-i", path.join(dir, "capture.webm"),
      ...(mix === null ? [] : ["-i", mix]),
      "-f", "ffmetadata", "-i", meta,
    ];
    const metaIndex = String(mix === null ? 1 : 2);
    const audio =
      mix === null
        ? ["-an"]
        : [
            "-map", "1:a",
            "-af", `loudnorm=${LOUDNESS}:${await measureLoudness(mix)}`,
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
          ];
    await ffmpeg([
      ...inputs,
      "-filter_complex", videoGraph(edl, canvas),
      "-map", "[outv]", "-map_metadata", metaIndex, "-map_chapters", metaIndex,
      ...audio,
      "-t", sec(edl.durationMs),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
      "-movflags", "+faststart", outFile,
    ]);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/** Poster frame and a 4x4 contact sheet of the MP4. */
export async function stills(opts: {
  mp4: string;
  poster: string;
  sheet: string;
  posterMs: number;
  durationMs: number;
}): Promise<void> {
  await ffmpeg(["-ss", sec(opts.posterMs), "-i", opts.mp4, "-frames:v", "1", opts.poster]);
  // 20 sampled frames are enough to fill a 4x4 grid whatever the duration.
  const framesPerSecond = (20 / (opts.durationMs / 1000)).toFixed(6);
  await ffmpeg([
    "-i", opts.mp4, "-vf", `fps=${framesPerSecond},scale=320:-2,tile=4x4`,
    "-frames:v", "1", opts.sheet,
  ]);
}

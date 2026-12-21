import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { command } from "automation-core/runtime";
import { normalizeFilter } from "./ffmpeg.ts";
import { object, parse, parseJSONText, string } from "automation-core/schema";
import { chapterMetadata } from "./srt.ts";
import type { Edl, Segment } from "./edl.ts";
import type { Theme, TitleCard } from "./theme.ts";
import { calloutHtml, titleCardHtml } from "./overlays.ts";
import type { Voiced } from "./voice.ts";
import type { Callout } from "./script.ts";
import { renderCards, type Card } from "./cards.ts";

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

export type Clip =
  | { title: TitleCard }
  | ({ file: string; range?: Segment } & Callout);

interface AssembleInput {
  clips: Clip[];
  outFile: string;
  theme: Theme;
  maxRate?: number;
  edit?: { edl: Edl; voices: Map<string, Voiced> };
}

async function videoGraph({ theme, clips }: AssembleInput, work: string) {
  const { canvas } = theme;
  const cards: Card[] = [];
  const inputs: string[][] = [];
  const sources = new Map<string, number>();
  const frames = (ms: number) => Math.round((ms * canvas.fps) / 1000);
  const normalize = normalizeFilter(canvas.width, canvas.height, canvas.fps);
  function card(html: string, durationMs?: number) {
    const file = path.join(work, `card-${cards.length}.png`);
    cards.push({ path: file, html });
    const loop = durationMs ? ["-loop", "1", "-t", sec(durationMs)] : [];
    return inputs.push([...loop, "-i", file]) - 1;
  }

  const parts = clips.map((clip, i) => {
    if ("title" in clip) {
      const index = card(titleCardHtml(theme, clip.title), clip.title.durationMs);
      return `[${index}:v]${normalize}[v${i}]`;
    }
    const index = sources.get(clip.file) ?? inputs.push(["-i", clip.file]) - 1;
    sources.set(clip.file, index);
    let chain = `[${index}:v]${normalize}`;
    const s = clip.range;
    if (s) {
      chain += `,trim=start_frame=${frames(s.sourceInMs)}:end_frame=${frames(s.sourceOutMs)}`;
      chain += `,setpts=PTS-STARTPTS,tpad=stop=${frames(s.holdMs)}:stop_mode=clone`;
    }
    if (clip.label || clip.highlight || clip.point || clip.keys) {
      const delay = clip.showAfterMs ?? 0;
      if (s && delay > s.outEndMs - s.outStartMs - 1000 / canvas.fps + 1e-6) {
        throw new Error(`Callout starts too late for cue "${s.cueId}"`);
      }
      const overlay = card(calloutHtml(theme, clip));
      chain += `[base${i}];[base${i}][${overlay}:v]overlay=enable='gte(t,${sec(delay)})'`;
    }
    return `${chain}[v${i}]`;
  });
  await renderCards(canvas, cards);
  const joined = clips.map((_, i) => `[v${i}]`).join("");
  parts.push(`${joined}concat=n=${clips.length}:v=1:a=0[outv]`);
  return { inputs, graph: parts.join(";") };
}

/** Without an edit, retain every frame and omit audio and chapters. */
export async function assemble(input: AssembleInput): Promise<void> {
  const { outFile, edit, maxRate } = input;
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "video-core-"));
  try {
    const { inputs, graph } = await videoGraph(input, work);
    const output: string[] = [];
    if (edit?.edl.audio.length) {
      const mix = await mixAudio(edit.edl, edit.voices, work);
      output.push(
        "-map", `${inputs.length}:a`, "-af", `loudnorm=${LOUDNESS}:${await measureLoudness(mix)}`,
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
      );
      inputs.push(["-i", mix]);
    } else {
      output.push("-an");
    }
    if (edit) {
      const meta = path.join(work, "chapters.ffmeta");
      await fs.writeFile(meta, chapterMetadata(edit.edl.chapters));
      const index = String(inputs.length);
      inputs.push(["-f", "ffmetadata", "-i", meta]);
      output.push("-map_metadata", index, "-map_chapters", index, "-t", sec(edit.edl.durationMs));
    }
    if (maxRate) output.push("-maxrate", String(maxRate), "-bufsize", String(maxRate * 2));
    await ffmpeg([
      ...inputs.flat(), "-filter_complex", graph, "-map", "[outv]", ...output,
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
  // Sixteen frames spread evenly over the whole video fill the 4x4 grid.
  const framesPerSecond = (16 / (opts.durationMs / 1000)).toFixed(6);
  await ffmpeg([
    "-i", opts.mp4, "-vf", `fps=${framesPerSecond},scale=320:-2,tile=4x4`,
    "-frames:v", "1", opts.sheet,
  ]);
}

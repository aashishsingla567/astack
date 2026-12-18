import fs from "node:fs/promises";
import path from "node:path";
import { command, readJSON } from "../core.ts";
import { errorMessage, parse } from "../schema.ts";
import { timelineSchema } from "./edl.ts";
import { readMarkers, type Marker } from "./markers.ts";
import { probe, streamMs, type ProbeStream } from "./probe.ts";
import { parseScript, type Cue } from "./script.ts";
import { CAPTION_WIDTH, parseSrt, type SrtBlock } from "./srt.ts";
import type { Canvas } from "./theme.ts";

export const MAX_BYTES = 25_000_000;
export type Level = "quick" | "full";
export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

// Each check returns the first problem as text, or null when it passes.

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

function frameRate(text: string | undefined): number {
  const [num = "0", den = "1"] = (text ?? "0/1").split("/");
  return Number(num) / Number(den);
}

export function codecIssue(streams: ProbeStream[], canvas: Canvas, audio: boolean): string | null {
  const video = streams.find((s) => s.codec_type === "video");
  const sound = streams.find((s) => s.codec_type === "audio");
  if (video === undefined) return "no video stream";
  if (video.codec_name !== "h264" || video.pix_fmt !== "yuv420p") {
    return `video is ${video.codec_name}, ${video.pix_fmt ?? "unknown pixel format"}; expected h264, yuv420p`;
  }
  if (video.width !== canvas.width || video.height !== canvas.height) {
    return `video is ${video.width}x${video.height}; expected ${canvas.width}x${canvas.height}`;
  }
  const fps = frameRate(video.avg_frame_rate);
  if (Math.abs(fps - canvas.fps) > 0.01) return `video runs at ${fps} fps; expected ${canvas.fps}`;
  if (audio) return sound?.codec_name === "aac" ? null : `audio is ${sound?.codec_name ?? "missing"}; expected aac`;
  return sound === undefined ? null : "unexpected audio stream in a silent walkthrough";
}

export function durationIssue(actualMs: number, expectedMs: number, frameMs: number): string | null {
  return Math.abs(actualMs - expectedMs) > frameMs
    ? `file is ${actualMs} ms; the EDL says ${expectedMs} ms`
    : null;
}

export function avIssue(videoMs: number, audioMs: number, frameMs: number): string | null {
  return Math.abs(videoMs - audioMs) > frameMs
    ? `video is ${videoMs} ms and audio ${audioMs} ms`
    : null;
}

export function sizeIssue(bytes: number, maxBytes: number): string | null {
  return bytes > maxBytes ? `${bytes} bytes is over the ${maxBytes} byte budget` : null;
}

export function srtIssue(blocks: SrtBlock[], expected: string[]): string | null {
  if (blocks.length !== expected.length) {
    return `${blocks.length} SRT cues; the script has ${expected.length}`;
  }
  let previousEnd = 0;
  for (const [i, block] of blocks.entries()) {
    if (block.startMs >= block.endMs || block.startMs < previousEnd) {
      return `SRT cue ${i + 1} timing is not monotonic`;
    }
    previousEnd = block.endMs;
    if (normalize(block.lines.join(" ")) !== normalize(expected[i] ?? "")) {
      return `SRT cue ${i + 1} text differs from the script`;
    }
  }
  return null;
}

export function captionIssue(blocks: SrtBlock[]): string | null {
  const long = blocks.flatMap((b) => b.lines).find((line) => line.length > CAPTION_WIDTH);
  return long === undefined
    ? null
    : `caption line has ${long.length} characters; the limit is ${CAPTION_WIDTH}`;
}

export function stepsIssue(markers: Marker[], cues: Cue[]): string | null {
  const recorded = (cue: Cue) =>
    markers.some((m) => m.kind === "step-begin" && m.id === cue.step) &&
    markers.some((m) => m.kind === "step-end" && m.id === cue.step);
  const missing = cues.filter((cue) => !recorded(cue));
  return missing.length === 0
    ? null
    : `no recorded step for cue ${missing.map((c) => c.id).join(", ")}`;
}

export function errorIssue(markers: Marker[]): string | null {
  const count = markers.filter((m) => m.kind === "error").length;
  return count === 0 ? null : `${count} page or console error(s) were recorded`;
}

export function loudnessIssue(integrated: number, truePeak: number): string | null {
  if (Math.abs(integrated + 16) > 0.5) {
    return `integrated loudness is ${integrated} LUFS; the target is -16 ±0.5`;
  }
  return truePeak > -1 ? `true peak is ${truePeak} dBFS; the limit is -1` : null;
}

/** Fails when a voiced window is covered entirely by detected silence. */
export function silenceIssue(
  silences: Array<[number, number]>,
  windows: Array<[number, number]>,
): string | null {
  const silent = windows.find(([start, end]) =>
    silences.some(([s, e]) => s <= start + 0.05 && e >= end - 0.05),
  );
  return silent === undefined ? null : `the voiced window at ${silent[0]} s is silent`;
}

/** Reads the integrated loudness and true peak from ebur128's summary. */
export function parseLoudness(stderr: string): { integrated: number; truePeak: number } {
  const integrated = /\bI:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(stderr)?.[1];
  const peak = /True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(stderr)?.[1];
  if (integrated === undefined || peak === undefined) throw new Error("ebur128 printed no summary");
  return { integrated: Number(integrated), truePeak: Number(peak) };
}

/** Silent intervals from silencedetect; an interval with no end runs to the file's end. */
export function parseSilences(stderr: string): Array<[number, number]> {
  const starts = [...stderr.matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/silence_end: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  return starts.map((start, i): [number, number] => [start, ends[i] ?? Infinity]);
}

async function run(name: string, check: () => Promise<string | null>): Promise<CheckResult> {
  try {
    const issue = await check();
    return issue === null ? { name, ok: true, detail: "ok" } : { name, ok: false, detail: issue };
  } catch (error) {
    return { name, ok: false, detail: `could not run: ${errorMessage(error)}` };
  }
}

/** Checks the built out/ folder. `quick` covers structure; `full` adds audio and caption checks. */
export async function verifyWalkthrough(dir: string, level: Level): Promise<CheckResult[]> {
  const script = parseScript(await readJSON(path.join(dir, "script.json")));
  const markers = await readMarkers(dir);
  const timeline = parse(
    timelineSchema,
    await readJSON(path.join(dir, "out", "timeline.json")),
    "timeline.json",
  );
  const mp4 = path.join(dir, "out", `${timeline.slug}.mp4`);
  const srt = path.join(dir, "out", `${timeline.slug}.srt`);
  const audio = timeline.audio.length > 0;
  const frameMs = 1000 / timeline.canvas.fps;
  const readSrt = async () => parseSrt(await fs.readFile(srt, "utf8"));
  const ffmpegReport = (filter: string) =>
    command(["ffmpeg", "-hide_banner", "-nostats", "-i", mp4, "-af", filter, "-f", "null", "-"]);

  const checks: Array<[string, () => Promise<string | null>]> = [
    ["codec", async () => codecIssue((await probe(mp4)).streams, timeline.canvas, audio)],
    ["duration", async () => durationIssue((await probe(mp4)).durationMs, timeline.durationMs, frameMs)],
    ["size", async () => sizeIssue((await fs.stat(mp4)).size, MAX_BYTES)],
    [
      "srt",
      async () => srtIssue(await readSrt(), script.cues.map((c) => c.caption ?? c.say)),
    ],
    ["steps", async () => stepsIssue(markers, script.cues)],
    ["errors", async () => errorIssue(markers)],
  ];
  if (audio) {
    checks.push([
      "av-duration",
      async () => {
        const { streams } = await probe(mp4);
        return avIssue(
          streamMs(streams.find((s) => s.codec_type === "video")),
          streamMs(streams.find((s) => s.codec_type === "audio")),
          frameMs,
        );
      },
    ]);
  }
  if (level === "full") {
    checks.push(["caption-width", async () => captionIssue(await readSrt())]);
    if (audio) {
      checks.push([
        "loudness",
        async () => {
          const { integrated, truePeak } = parseLoudness(
            (await ffmpegReport("ebur128=peak=true")).stderr,
          );
          return loudnessIssue(integrated, truePeak);
        },
      ]);
      const windows = timeline.audio.map((a): [number, number] => [
        a.offsetMs / 1000,
        (a.offsetMs + a.durationMs) / 1000,
      ]);
      checks.push([
        "silence",
        async () =>
          silenceIssue(
            parseSilences((await ffmpegReport("silencedetect=noise=-50dB:d=0.3")).stderr),
            windows,
          ),
      ]);
    }
  }
  const results: CheckResult[] = [];
  for (const [name, check] of checks) results.push(await run(name, check));
  return results;
}

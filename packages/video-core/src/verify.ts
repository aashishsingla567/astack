import fs from "node:fs/promises";
import path from "node:path";
import { command, readJSON } from "automation-core/runtime";
import { errorMessage, parse } from "automation-core/schema";
import { timelineSchema, type Timeline } from "./edl.ts";
import { readMarkers, type Marker } from "./markers.ts";
import { probe, streamMs, type ProbeStream } from "./ffmpeg.ts";
import { parseScript, type Cue, type Script } from "./script.ts";
import { srtTime } from "./srt.ts";
import type { Canvas } from "./theme.ts";

export const MAX_BYTES = 25_000_000;
export type Level = "quick" | "full";
export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

// Each check returns the first problem as text, or null when it passes.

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
  if (!Number.isFinite(fps) || Math.abs(fps - canvas.fps) > 0.01) return `video runs at ${fps} fps; expected ${canvas.fps}`;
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

/** Reads the integrated loudness and true peak from ebur128's final summary, not its running lines. */
export function parseLoudness(stderr: string): { integrated: number; truePeak: number } {
  const summaryAt = stderr.lastIndexOf("Summary:");
  if (summaryAt < 0) throw new Error("ebur128 printed no summary");
  const summary = stderr.slice(summaryAt);
  const integrated = /\bI:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(summary)?.[1];
  const peak = /True peak:\s+Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/.exec(summary)?.[1];
  if (integrated === undefined || peak === undefined) throw new Error("ebur128 printed no summary");
  return { integrated: Number(integrated), truePeak: Number(peak) };
}

/** Silent intervals from silencedetect; an interval with no end runs to the file's end. */
export function parseSilences(stderr: string): Array<[number, number]> {
  const starts = [...stderr.matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/silence_end: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  return starts.map((start, i): [number, number] => [start, ends[i] ?? Infinity]);
}

function captionIssue(srt: string, { cues, pacing }: Script, { segments, durationMs }: Timeline) {
  const blocks = srt.trim().split(/\r?\n\r?\n/);
  if (blocks.length !== cues.length || segments.length !== cues.length) return "wrong caption count";
  let previousEnd = 0;
  for (const [i, cue] of cues.entries()) {
    const segment = segments[i];
    if (segment?.cueId !== cue.id) return `wrong cue order at ${cue.id}`;
    const start = segment.outStartMs + pacing.leadMs;
    const end = start + segment.voiceMs;
    const [index, times, ...lines] = blocks[i]?.split(/\r?\n/) ?? [];
    if (index !== String(i + 1) || times !== `${srtTime(start)} --> ${srtTime(end)}` ||
        Math.round(start) < previousEnd || Math.round(end) <= Math.round(start) ||
        Math.round(end) > Math.round(Math.min(segment.outEndMs, durationMs))) {
      return `invalid caption timing for ${cue.id}`;
    }
    if (lines.join(" ") !== (cue.caption ?? cue.say).trim().replace(/\s+/g, " ")) {
      return `wrong caption text for ${cue.id}`;
    }
    previousEnd = Math.round(end);
  }
  return null;
}

/** Hold each read error for the checks that depend on it. */
async function input<T>(load: () => Promise<T>): Promise<() => T> {
  try {
    const value = await load();
    return () => value;
  } catch (error) {
    return () => { throw error; };
  }
}

export async function verifyWalkthrough(dir: string, level: Level): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  function check(name: string, run: () => string | null) {
    try {
      const issue = run();
      results.push({ name, ok: issue === null, detail: issue ?? "ok" });
    } catch (error) {
      results.push({ name, ok: false, detail: `could not run: ${errorMessage(error)}` });
    }
  }

  const out = path.join(dir, "out");
  const script = await input(async () => parseScript(await readJSON(path.join(dir, "script.json"))));
  const markers = await input(() => readMarkers(dir));
  const data = readJSON(path.join(out, "timeline.json")).then((raw) => parse(timelineSchema, raw, "timeline.json"));
  const timeline = await input(() => data);
  const hasAudio = await data.then((t) => t.audio.length > 0, () => true);
  const file = (ext: string) => path.join(out, `${timeline().slug}.${ext}`);
  const media = await input(() => probe(file("mp4")));
  const stat = await input(() => fs.stat(file("mp4")));
  const captions = await input(() => fs.readFile(file("srt"), "utf8"));
  const frameMs = () => 1000 / timeline().canvas.fps;
  check("codec", () => codecIssue(media().streams, timeline().canvas, hasAudio));
  check("duration", () => durationIssue(media().durationMs, timeline().durationMs, frameMs()));
  check("size", () => sizeIssue(stat().size, MAX_BYTES));
  check("srt", () => captionIssue(captions(), script(), timeline()));
  check("steps", () => stepsIssue(markers(), script().cues));
  check("errors", () => errorIssue(markers()));
  if (!hasAudio) return results;

  const ms = (kind: string) => streamMs(media().streams.find((s) => s.codec_type === kind));
  check("av-duration", () => avIssue(ms("video"), ms("audio"), frameMs()));
  if (level === "full") {
    const report = await input(async () => (await command([
      "ffmpeg", "-hide_banner", "-nostats", "-i", file("mp4"), "-vn",
      "-af", "silencedetect=noise=-50dB:d=0.3,ebur128=peak=true", "-f", "null", "-",
    ])).stderr);
    check("loudness", () => {
      const { integrated, truePeak } = parseLoudness(report());
      return loudnessIssue(integrated, truePeak);
    });
    check("silence", () => silenceIssue(parseSilences(report()), timeline().audio.map(
      (a) => [a.offsetMs / 1000, (a.offsetMs + a.durationMs) / 1000],
    )));
  }
  return results;
}

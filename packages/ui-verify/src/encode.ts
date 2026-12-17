import fs from "node:fs/promises";
import path from "node:path";
import { command } from "./core.ts";
import { cardPNG } from "./cards.ts";
import { isRecord, type ReviewMappingEntry } from "./types.ts";

export interface SourceClipDetails {
  source: string;
  sourceSha256: string;
  sourceStart: number;
  sourceEnd: number;
}

export interface ReplayClipDetails {
  source: string;
  sourceSha256?: string;
  documentIndex: number;
  replayStart: number;
  replayEnd: number;
  skippedSeconds: number;
  frames: number;
}

export type Clip =
  | { kind: "card"; caseId: string; lines: string[] }
  | { kind: "video"; caseId: string; input: string[]; duration: number; details: SourceClipDetails }
  | { kind: "frames"; caseId: string; input: string[]; duration: number; details: ReplayClipDetails };

const cardSeconds = 0.6;

/** Joins cards and clips into one H.264 file in a single encode. */
export async function encodeClips(
  clips: Clip[],
  {
    tempDir,
    width,
    height,
    maxBytes,
  }: { tempDir: string; width: number; height: number; maxBytes: number },
) {
  if (width % 2 || height % 2) throw new Error("H.264 evidence dimensions must be even");
  const inputs: string[] = [];
  const filters: string[] = [];
  const mapping: ReviewMappingEntry[] = [];
  let timeline = 0;
  const normalize = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=20,format=yuv420p,setpts=PTS-STARTPTS`;

  for (const [index, clip] of clips.entries()) {
    let seconds = cardSeconds;
    if (clip.kind === "card") {
      const card = path.join(tempDir, `${index}.png`);
      await fs.writeFile(card, cardPNG(width, height, clip.lines));
      inputs.push("-loop", "1", "-t", String(cardSeconds), "-i", card);
      mapping.push({
        kind: "case-card",
        caseId: clip.caseId,
        reviewStart: timeline,
        reviewEnd: timeline + seconds,
      });
    } else if (clip.kind === "video") {
      inputs.push(...clip.input);
      seconds = clip.duration;
      mapping.push({
        kind: "source",
        caseId: clip.caseId,
        ...clip.details,
        reviewStart: timeline,
        reviewEnd: timeline + seconds,
      });
    } else {
      inputs.push(...clip.input);
      seconds = clip.duration;
      mapping.push({
        kind: "replay-render",
        caseId: clip.caseId,
        ...clip.details,
        reviewStart: timeline,
        reviewEnd: timeline + seconds,
      });
    }
    filters.push(`[${index}:v]${normalize}[v${index}]`);
    timeline += seconds;
  }

  const bitrate = Math.floor((maxBytes * 8 * 0.9) / timeline);
  if (bitrate < 500_000) {
    throw new Error(
      "Video budget too small for readable scoped capture; narrow the scope or increase it",
    );
  }
  filters.push(`${clips.map((_, i) => `[v${i}]`).join("")}concat=n=${clips.length}:v=1:a=0[out]`);
  const candidate = path.join(tempDir, "candidate.mp4");
  await command([
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[out]",
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-maxrate",
    String(bitrate),
    "-bufsize",
    String(bitrate * 2),
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    candidate,
  ]);
  const bytes = (await fs.stat(candidate)).size;
  if (bytes > maxBytes) {
    throw new Error("Video exceeds budget; adjust scope/budget rather than repeatedly encoding");
  }
  const probeRaw: unknown = JSON.parse(
    (
      await command([
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        candidate,
      ])
    ).stdout,
  );
  const duration =
    isRecord(probeRaw) &&
    isRecord(probeRaw.format) &&
    (typeof probeRaw.format.duration === "string" || typeof probeRaw.format.duration === "number")
      ? Number(probeRaw.format.duration)
      : NaN;
  if (!(duration > 0)) throw new Error("Final video is empty");
  return { candidate, bytes, duration, mapping };
}

import fs from "node:fs/promises";
import path from "node:path";
import { readJSON, writeJSON } from "../core.ts";
import { assemble, stills } from "./assemble.ts";
import { buildEdl, type Timeline } from "./edl.ts";
import { readMarkers } from "./markers.ts";
import { parseScript, slugify } from "./script.ts";
import { buildSrt, chapterList, chapterMetadata } from "./srt.ts";
import { loadTheme } from "./theme.ts";
import { voiceCues, type VoiceSpec } from "./voice.ts";

/** Builds out/ from `<dir>/script.json`, `markers.json` and `theme.json`; no re-recording needed. */
export async function buildWalkthrough(dir: string, voice: VoiceSpec) {
  const script = parseScript(await readJSON(path.join(dir, "script.json")));
  const markers = await readMarkers(dir);
  const theme = await loadTheme(dir);
  const voices = await voiceCues(voice, script.cues, dir, script.pacing.wpm);
  const edl = buildEdl({
    cues: script.cues,
    markers,
    pacing: script.pacing,
    voices,
    audio: voice.kind !== "silent",
    fps: theme.canvas.fps,
  });
  const slug = slugify(script.title);
  const out = path.join(dir, "out");
  const mp4 = path.join(out, `${slug}.mp4`);
  await fs.mkdir(out, { recursive: true });
  await assemble({
    dir,
    outFile: mp4,
    canvas: theme.canvas,
    edl,
    voices,
    chapters: chapterMetadata(edl.chapters),
  });

  const captions = edl.segments.map((s) => {
    const startMs = s.outStartMs + script.pacing.leadMs;
    return { text: s.text, startMs, endMs: startMs + s.voiceMs };
  });
  const timeline: Timeline = { version: 1, slug, voice: voice.kind, canvas: theme.canvas, ...edl };
  await writeJSON(path.join(out, "timeline.json"), timeline);
  await fs.writeFile(path.join(out, `${slug}.srt`), buildSrt(captions));
  await fs.writeFile(path.join(out, "chapters.txt"), chapterList(edl.chapters));
  const frameMs = 1000 / theme.canvas.fps;
  await stills({
    mp4,
    poster: path.join(out, "poster.png"),
    sheet: path.join(out, "contact-sheet.png"),
    // The first frame after the first cue, which is the title when the title cue comes first.
    posterMs: Math.min(edl.segments[0]?.outEndMs ?? 0, edl.durationMs - frameMs),
    durationMs: edl.durationMs,
  });
  return { slug, out, voice: voice.kind, durationMs: edl.durationMs };
}

import fs from "node:fs/promises";
import path from "node:path";
import { readJSON, writeJSON } from "automation-core/runtime";
import { assemble, stills } from "./assemble.ts";
import { buildEdl, type Timeline } from "./edl.ts";
import { readMarkers, writeMarkers, type Marker } from "./markers.ts";
import { parseScript, slugify } from "./script.ts";
import { buildSrt, captionsFrom, chapterList } from "./srt.ts";
import { loadTheme } from "./theme.ts";
import { voiceCues, type VoiceSpec } from "./voice.ts";

export interface VideoSource {
  file: string;
  markers: Marker[];
}

export async function buildVideo(dir: string, voice: VoiceSpec, sources?: VideoSource[]) {
  const script = parseScript(await readJSON(path.join(dir, "script.json")));
  const clips = sources ?? [{ file: path.join(dir, "capture.webm"), markers: await readMarkers(dir) }];
  const markers = clips.flatMap((clip) => clip.markers);
  const shots = script.cues.map((cue) => {
    const matches = clips.filter((clip) => clip.markers.some((m) => m.kind === "step-begin" && m.id === cue.step));
    const [clip] = matches;
    if (!clip || matches.length !== 1) throw new Error(`Expected one source for step "${cue.step}"`);
    return { file: clip.file, ...cue };
  });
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
    clips: shots.map((shot, i) => ({ ...shot, range: edl.segments[i] })),
    outFile: mp4,
    theme,
    edit: { edl, voices },
  });

  if (sources) await writeMarkers(dir, markers);
  const captions = captionsFrom(edl.segments, script.pacing.leadMs);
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

import fs from "node:fs/promises";
import path from "node:path";
import { command, hash } from "../core.ts";
import { probe } from "./probe.ts";
import type { Cue } from "./script.ts";

export type VoiceSpec =
  | { kind: "silent" }
  | { kind: "command"; argv: string[]; voice: string }
  | { kind: "files"; dir: string };

export interface Voiced {
  durationMs: number;
  /** Audio file for the cue, or null for silent timing. */
  file: string | null;
}

const AUDIO_FILE = /^(.+)\.(wav|mp3|m4a|flac)$/;

/** Silent timing from words per minute. */
export function silentMs(text: string, wpm: number): number {
  return Math.round((text.trim().split(/\s+/).length / wpm) * 60000);
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** Produces one voice per cue. `command` results are cached by a hash of provider, argv, voice and text. */
export async function voiceCues(
  spec: VoiceSpec,
  cues: Cue[],
  dir: string,
  wpm: number,
): Promise<Map<string, Voiced>> {
  const voices = new Map<string, Voiced>();
  if (spec.kind === "silent") {
    for (const cue of cues) voices.set(cue.id, { durationMs: silentMs(cue.say, wpm), file: null });
    return voices;
  }
  if (spec.kind === "files") {
    const names = await fs.readdir(spec.dir);
    for (const cue of cues) {
      const matches = names.filter((name) => AUDIO_FILE.exec(name)?.[1] === cue.id);
      const [only, ...rest] = matches;
      if (only === undefined || rest.length > 0) {
        throw new Error(
          `files voice needs exactly one audio file for cue "${cue.id}"; found ${matches.length}`,
        );
      }
      const file = path.join(spec.dir, only);
      voices.set(cue.id, { durationMs: (await probe(file)).durationMs, file });
    }
    return voices;
  }
  if (!spec.argv.some((arg) => arg.includes("{text}")) || !spec.argv.some((arg) => arg.includes("{out}"))) {
    throw new Error("--voice-command needs both {text} and {out} placeholders");
  }
  const cache = path.join(dir, "voice-cache");
  await fs.mkdir(cache, { recursive: true });
  for (const cue of cues) {
    const file = path.join(cache, `${hash(JSON.stringify(["command", spec.argv, spec.voice, cue.say]))}.wav`);
    if (!(await exists(file))) {
      const argv = spec.argv.map((arg) =>
        arg.replace(/\{(text|out)\}/g, (_, key: string) => (key === "text" ? cue.say : file)),
      );
      await command(argv);
      if (!(await exists(file))) throw new Error(`voice command wrote no file for cue "${cue.id}"`);
    }
    voices.set(cue.id, { durationMs: (await probe(file)).durationMs, file });
  }
  return voices;
}

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { command, hash, readJSON } from "../core.ts";
import {
  array,
  errorMessage,
  isRecord,
  literal,
  optional,
  parse,
  positiveInteger,
  string,
  strictObject,
  type Infer,
} from "../schema.ts";
import { probe } from "./probe.ts";
import type { Cue } from "./script.ts";

const silentSchema = strictObject({ kind: literal("silent"), wpm: optional(positiveInteger) });
const commandSchema = strictObject({ kind: literal("command"), argv: array(string) });
const filesSchema = strictObject({ kind: literal("files"), dir: string });

/** The voice config: `silent` times cues by words per minute, `command` runs argv, `files` reads audio. */
export type VoiceSpec =
  | Infer<typeof silentSchema>
  | Infer<typeof commandSchema>
  | Infer<typeof filesSchema>;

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

/** Validates a voice config. The kind picks the shape, and unknown keys are rejected. */
export function parseVoiceConfig(raw: unknown, file: string): VoiceSpec {
  const kind = isRecord(raw) ? raw.kind : undefined;
  if (kind === "command") return parse(commandSchema, raw, file);
  if (kind === "files") return parse(filesSchema, raw, file);
  return parse(silentSchema, raw, file);
}

/** The voice config: `configFile` when given, else `<dir>/voice.json` when it exists, else silent. */
export async function loadVoiceSpec(configFile: string | undefined, dir: string): Promise<VoiceSpec> {
  const file = path.resolve(configFile ?? path.join(dir, "voice.json"));
  if (configFile === undefined && !(await exists(file))) return { kind: "silent" };
  const spec = parseVoiceConfig(await readJSON(file), file);
  // A files directory is relative to the config file.
  return spec.kind === "files"
    ? { kind: "files", dir: path.resolve(path.dirname(file), spec.dir) }
    : spec;
}

/** Runs the command into a temp file, and renames it into the cache only after a zero exit and a probe. */
async function synthesize(argv: string[], cue: Cue, file: string): Promise<void> {
  const temp = path.join(path.dirname(file), `${randomUUID()}.tmp.wav`);
  try {
    await command(
      argv.map((arg) =>
        arg.replace(/\{(text|out)\}/g, (_, key: string) => (key === "text" ? cue.say : temp)),
      ),
    );
    if (!(await exists(temp))) throw new Error("the command wrote no file");
    await probe(temp);
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw new Error(`voice for cue "${cue.id}" failed: ${errorMessage(error)}`, { cause: error });
  }
}

/** Produces one voice per cue. `command` results are cached by a hash of argv and text. */
export async function voiceCues(
  spec: VoiceSpec,
  cues: Cue[],
  dir: string,
  wpm: number,
): Promise<Map<string, Voiced>> {
  const voices = new Map<string, Voiced>();
  if (spec.kind === "silent") {
    for (const cue of cues) {
      voices.set(cue.id, { durationMs: silentMs(cue.say, spec.wpm ?? wpm), file: null });
    }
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
    throw new Error("A command voice needs both {text} and {out} placeholders");
  }
  const cache = path.join(dir, "voice-cache");
  await fs.mkdir(cache, { recursive: true });
  for (const cue of cues) {
    const file = path.join(cache, `${hash(JSON.stringify(["command", spec.argv, cue.say]))}.wav`);
    if (!(await exists(file))) await synthesize(spec.argv, cue, file);
    voices.set(cue.id, { durationMs: (await probe(file)).durationMs, file });
  }
  return voices;
}

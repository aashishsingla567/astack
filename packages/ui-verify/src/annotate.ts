import fs from "node:fs/promises";
import path from "node:path";
import { buildVideo, type VideoSource } from "video-core/build";
import { hash, readJSON } from "automation-core/runtime";
import { object, parse, string } from "automation-core/schema";
import { loadVoiceSpec } from "video-core/voice";
import { reviewMetadataSchema } from "./types.ts";

async function reviewSource(run: string, prefix: string): Promise<VideoSource> {
  const file = path.resolve(run, "review.mp4");
  const review = parse(reviewMetadataSchema, await readJSON(path.join(run, "review.json")), "review.json");
  const result = parse(
    object({ review: object({ sha256: string }) }),
    await readJSON(path.join(run, "result.json")),
    "result.json",
  );
  if (review.sha256 !== result.review.sha256 || hash(await fs.readFile(file)) !== review.sha256) {
    throw new Error(`Review video does not match the packaged run at ${run}`);
  }
  const markers: VideoSource["markers"] = [];
  for (const clip of review.mapping ?? []) {
    if (clip.kind !== "source") continue;
    const id = prefix + clip.caseId;
    markers.push(
      { kind: "step-begin", id, tMs: clip.reviewStart * 1000 },
      { kind: "step-end", id, tMs: clip.reviewEnd * 1000 },
    );
  }
  if (!markers.length) throw new Error(`No recorded cases in ${run}`);
  return { file, markers };
}

export async function annotate(options: {
  run: string;
  before?: string;
  dir: string;
  voiceConfig?: string;
}) {
  const { run, before, voiceConfig } = options;
  const dir = await fs.realpath(options.dir);
  const sources = before
    ? [await reviewSource(before, "before/"), await reviewSource(run, "after/")]
    : [await reviewSource(run, "")];
  for (const source of sources) {
    const root = await fs.realpath(path.dirname(source.file));
    if (dir === root || dir.startsWith(root + path.sep)) {
      throw new Error("Use an annotation directory outside the evidence bundle");
    }
  }
  const video = await buildVideo(dir, voiceConfig ? await loadVoiceSpec(voiceConfig, dir) : { kind: "silent" }, sources);
  return { ...video, kind: "annotated", originals: sources.map((s) => s.file) };
}

import fs from "node:fs/promises";
import path from "node:path";
import { writeJSON } from "./fsutil.ts";
import { hash, isErrnoCode, readJSON } from "./proc.ts";
import { launchChromium } from "./project.ts";
import { encodeClips, type Clip } from "./encode.ts";
import {
  frameClip,
  renderProvenance,
  renderReplayFrames,
} from "./render-video.ts";
import type { Browser } from "@playwright/test";
import {
  packageResultSchema,
  packagedReviewMetadataSchema,
  parse,
  type PackageResult,
  type PackagedReviewMetadata,
  type RetentionMode,
} from "./schemas.ts";

/** Packages recorded replay evidence into one review MP4 and updates retention state. */
export async function packageVideo(
  runDir: string,
  maxBytes = 8_000_000,
  options: {
    keepDebug?: boolean;
    fps?: number;
    timing?: "skip-idle" | "real";
    signal?: AbortSignal;
  } = {},
): Promise<PackagedReviewMetadata> {
  runDir = path.resolve(runDir);
  const lockPath = path.join(runDir, ".packaging.lock");
  let lock: Awaited<ReturnType<typeof fs.open>>;
  try {
    lock = await fs.open(lockPath, "wx", 0o600);
  } catch {
    throw new Error(
      "Packaging already running or interrupted; inspect .packaging.lock before recovery",
    );
  }
  try {
    return await assemble(runDir, maxBytes, options);
  } finally {
    await lock.close();
    await fs.rm(lockPath, { force: true });
  }
}

async function finalizeCompact(
  runDir: string,
  result: PackageResult,
  review: PackagedReviewMetadata,
): Promise<PackageResult> {
  for (const name of [
    "artifacts",
    "html",
    "frozen-inputs",
    "attempts.json",
    "playwright.json",
    "process.log",
    "job.json",
    "process-state.json",
    "review",
  ]) {
    await fs.rm(path.join(runDir, name), { recursive: true, force: true });
  }
  const nextResult: PackageResult = { ...result, retention: "compact" };
  review.retention = "compact";
  await writeJSON(path.join(runDir, "result.json"), nextResult);
  await writeJSON(path.join(runDir, "review.json"), review);
  return nextResult;
}

async function assemble(
  runDir: string,
  maxBytes = 8_000_000,
  {
    keepDebug = false,
    fps,
    timing,
    signal,
  }: { keepDebug?: boolean; fps?: number; timing?: "skip-idle" | "real"; signal?: AbortSignal } = {},
): Promise<PackagedReviewMetadata> {
  signal?.throwIfAborted();
  runDir = path.resolve(runDir);
  if (!Number.isInteger(maxBytes) || maxBytes < 100_000 || maxBytes > 100_000_000) {
    throw new Error("Video size budget must be 100KB-100MB");
  }
  const result = parse(packageResultSchema, await readJSON(path.join(runDir, "result.json")), "result.json");
  if (
    result.runDir !== (await fs.realpath(runDir)) ||
    result.id !== path.basename(runDir) ||
    !/^(?:\d+-[a-f0-9]{8}|\d{8}-\d{4}-[a-f0-9]{4,8})$/.test(result.id)
  ) {
    throw new Error("Bundle identity mismatch; refusing packaging or cleanup");
  }
  const reviewPath = path.join(runDir, "review.json");
  const rawPrior = await readJSON(reviewPath).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return null;
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid ${reviewPath}: ${error.message}`, { cause: error });
    }
    throw error;
  });
  const prior =
    rawPrior === null ? null : parse(packagedReviewMetadataSchema, rawPrior, reviewPath);
  const output = path.join(runDir, "review.mp4");
  const existingBytes = await fs.readFile(output).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return null;
    throw error;
  });
  if (
    fps === undefined &&
    timing === undefined &&
    prior &&
    existingBytes &&
    hash(existingBytes) === prior.sha256 &&
    prior.bytes <= maxBytes
  ) {
    if (keepDebug && prior.retention !== "debug") {
      throw new Error(
        "Temporary sources were already removed; rerun with --keep-debug to retain them",
      );
    }
    if (
      !keepDebug &&
      (prior.retention === "compact" || prior.retention === "compact-pending-cleanup")
    ) {
      await finalizeCompact(runDir, result, prior);
    }
    return prior;
  }
  const width = 1280;
  const height = 800;
  const tempDir = path.join(runDir, "review");
  await fs.mkdir(tempDir, { recursive: true });
  const clips: Clip[] = [];
  let browser: Browser | undefined;
  let renderMs = 0;
  try {
    for (const c of result.cases) {
      signal?.throwIfAborted();
      const sources: Clip[] = [];
      const replayPath = c.replay?.files?.bundle ?? c.replay?.files?.events;
      const replaySha = c.replay?.files?.bundle
        ? c.replay?.sha256?.bundle
        : c.replay?.sha256?.events;
      if (replayPath) {
        const began = Date.now();
        const source = { path: replayPath, sha256: replaySha };
        browser ??= await launchChromium(result.root);
        const rendered = await renderReplayFrames(
          browser,
          path.resolve(runDir, source.path),
          path.join(tempDir, c.id),
          {
            ...(fps !== undefined ? { fps } : {}),
            ...(timing !== undefined ? { timing } : {}),
            sha256: source.sha256,
            within: runDir,
            ...(signal !== undefined ? { signal } : {}),
          },
        );
        sources.push(...rendered.map((clip) => frameClip(c.id, clip, source)));
        renderMs += Date.now() - began;
      }
      clips.push(
        {
          kind: "card",
          caseId: c.id,
          lines: [c.id, c.outcome, ...(sources.length ? [] : ["NO RECORDING"])],
        },
        ...sources,
      );
    }
  } finally {
    await browser?.close();
  }
  const { candidate, bytes, duration, mapping } = await encodeClips(clips, {
    tempDir,
    width,
    height,
    maxBytes,
    ...(signal !== undefined ? { signal } : {}),
  });
  await fs.rename(candidate, output);
  const retention: RetentionMode = keepDebug ? "debug" : "compact-pending-cleanup";
  const review: PackagedReviewMetadata = {
    path: "review.mp4",
    bytes,
    duration,
    sha256: hash(await fs.readFile(output)),
    maxBytes,
    source: "rrweb-replay",
    ...renderProvenance,
    renderSeconds: renderMs / 1000,
    retention,
    mapping,
  };
  await writeJSON(path.join(runDir, "review.json"), review);
  const nextResult: PackageResult = {
    ...result,
    review: { path: review.path, bytes, sha256: review.sha256 },
    retention,
  };
  await writeJSON(path.join(runDir, "result.json"), nextResult);
  if (!keepDebug) await finalizeCompact(runDir, nextResult, review);
  return review;
}

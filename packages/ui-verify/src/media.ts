import fs from "node:fs/promises";
import path from "node:path";
import { readJSON, writeJSON, hash } from "automation-core/runtime";
import { externalNotice } from "./core.ts";
import { assemble as encodeVideo, type Clip } from "video-core/assemble";
import { defaultTheme } from "video-core/theme";
import { probe } from "video-core/ffmpeg";
import { array } from "automation-core/schema";
import {
  isRecord,
  recordedTraceSchema,
  recordedVideoSchema,
  reviewMappingEntrySchema,
  type ReviewMappingEntry,
  type PackagedReviewMetadata,
  type RecordedTrace,
  type RetentionMode,
  type VideoSource,
} from "./types.ts";

interface PackageCaseRecord {
  id: string;
  outcome: string;
  videos: VideoSource[];
  traces: RecordedTrace[];
  raw: Record<string, unknown>;
}

interface PackageResultRecord {
  id: string;
  runDir: string;
  cases: PackageCaseRecord[];
  retention?: RetentionMode;
  review?: { path: string; bytes: number; sha256: string };
  raw: Record<string, unknown>;
}

interface PackageContractRecord {
  viewport: { width: number; height: number };
  baseURL: string | undefined;
}

function parsePackageResult(raw: unknown): PackageResultRecord {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.runDir !== "string" ||
    !Array.isArray(raw.cases)
  ) {
    throw new Error("Invalid result.json");
  }
  const cases: PackageCaseRecord[] = raw.cases.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.outcome !== "string") {
      throw new Error("Invalid case entry in result.json");
    }
    const rawVideos = Array.isArray(item.videos) ? item.videos : [];
    const videos: VideoSource[] = rawVideos.map((v) => {
      if (!recordedVideoSchema.is(v)) {
        throw new Error(`Invalid video metadata for case ${item.id}`);
      }
      return v;
    });
    const rawTraces = Array.isArray(item.traces) ? item.traces : [];
    const traces: RecordedTrace[] = rawTraces.map((t) => {
      if (!recordedTraceSchema.is(t)) {
        throw new Error(`Invalid trace metadata for case ${item.id}`);
      }
      return t;
    });
    return {
      id: item.id,
      outcome: item.outcome,
      videos,
      traces,
      raw: item,
    };
  });
  return {
    id: raw.id,
    runDir: raw.runDir,
    cases,
    raw,
  };
}

function parsePackageContract(raw: unknown): PackageContractRecord {
  if (!isRecord(raw) || !isRecord(raw.profile)) {
    throw new Error("Invalid contract.json");
  }
  const vp = isRecord(raw.profile.viewport) ? raw.profile.viewport : undefined;
  const viewport =
    vp && typeof vp.width === "number" && typeof vp.height === "number"
      ? { width: vp.width, height: vp.height }
      : { width: 1280, height: 800 };
  const baseURL = typeof raw.profile.baseURL === "string" ? raw.profile.baseURL : undefined;
  return { viewport, baseURL };
}

const mappingListSchema = array(reviewMappingEntrySchema);

function parsePriorReview(raw: unknown): PackagedReviewMetadata | null {
  if (
    !isRecord(raw) ||
    typeof raw.path !== "string" ||
    typeof raw.bytes !== "number" ||
    typeof raw.duration !== "number" ||
    typeof raw.sha256 !== "string" ||
    typeof raw.source !== "string" ||
    typeof raw.encoding !== "string" ||
    typeof raw.processing !== "string" ||
    typeof raw.editing !== "string" ||
    !mappingListSchema.is(raw.mapping)
  ) {
    return null;
  }
  const retention =
    raw.retention === "compact" ||
    raw.retention === "compact-pending-cleanup" ||
    raw.retention === "debug"
      ? raw.retention
      : undefined;
  if (!retention) return null;
  return {
    path: raw.path,
    bytes: raw.bytes,
    duration: raw.duration,
    sha256: raw.sha256,
    source: raw.source,
    encoding: raw.encoding,
    processing: raw.processing,
    editing: raw.editing,
    retention,
    mapping: raw.mapping,
    ...(typeof raw.maxBytes === "number" ? { maxBytes: raw.maxBytes } : {}),
    ...(typeof raw.isolation === "string" ? { isolation: raw.isolation } : {}),
  };
}

/** Packages recorded case evidence into one review MP4 and updates retention state. */
export async function packageVideo(
  runDir: string,
  maxBytes = 8_000_000,
  options: { keepDebug?: boolean } = {},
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
  result: PackageResultRecord,
  review: PackagedReviewMetadata,
) {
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
  for (const c of result.cases) {
    const updatedVideos = c.videos.map((v) => ({ ...v, retained: false }));
    c.raw.videos = updatedVideos;
  }
  result.raw.retention = "compact";
  review.retention = "compact";
  await writeJSON(path.join(runDir, "result.json"), result.raw);
  await writeJSON(path.join(runDir, "review.json"), review);
}

async function assemble(
  runDir: string,
  maxBytes = 8_000_000,
  { keepDebug = false }: { keepDebug?: boolean } = {},
): Promise<PackagedReviewMetadata> {
  runDir = path.resolve(runDir);
  if (!Number.isInteger(maxBytes) || maxBytes < 100_000 || maxBytes > 100_000_000) {
    throw new Error("Video size budget must be 100KB-100MB");
  }
  const result = parsePackageResult(await readJSON(path.join(runDir, "result.json")));
  if (
    result.runDir !== (await fs.realpath(runDir)) ||
    result.id !== path.basename(runDir) ||
    !/^\d+-[a-f0-9]{8}$/.test(result.id)
  ) {
    throw new Error("Bundle identity mismatch; refusing packaging or cleanup");
  }
  const contract = parsePackageContract(await readJSON(path.join(runDir, "contract.json")));
  const prior = parsePriorReview(
    await readJSON(path.join(runDir, "review.json")).catch(() => null),
  );
  const output = path.join(runDir, "review.mp4");
  const existingBytes = await fs.readFile(output).catch(() => null);
  if (prior && existingBytes && hash(existingBytes) === prior.sha256 && prior.bytes <= maxBytes) {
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
  const { width, height } = contract.viewport;
  if (width % 2 || height % 2) throw new Error("H.264 evidence dimensions must be even");
  const tempDir = path.join(runDir, "review");
  await fs.mkdir(tempDir, { recursive: true });
  const fps = 20;
  const clips: Clip[] = [];
  const mapping: ReviewMappingEntry[] = [];
  let time = 0;
  for (const c of result.cases) {
    const title = {
      heading: c.id,
      eyebrow: c.outcome,
      subheading: c.videos.length ? undefined : "No recording",
      durationMs: 600,
    };
    clips.push({ title });
    const end = time + title.durationMs / 1000;
    mapping.push({ kind: "case-card", caseId: c.id, reviewStart: time, reviewEnd: end });
    time = end;
    for (const source of c.videos) {
      const input = path.resolve(runDir, source.path);
      if (
        !input.startsWith(runDir + path.sep) ||
        hash(await fs.readFile(input)) !== source.sha256
      ) {
        throw new Error("Recording changed or leaves the bundle");
      }
      clips.push({ file: input });
      const duration = Math.round(source.duration * fps) / fps;
      mapping.push({
        kind: "source",
        caseId: c.id,
        source: source.path,
        sourceSha256: source.sha256,
        sourceStart: 0,
        sourceEnd: source.duration,
        reviewStart: time,
        reviewEnd: time + duration,
      });
      time += duration;
    }
    if (c.traces.length) {
      const tracesDir = path.join(runDir, "traces");
      await fs.mkdir(tracesDir, { recursive: true });
      const packagedTraces: RecordedTrace[] = [];
      for (const [index, trace] of c.traces.entries()) {
        const input = path.resolve(runDir, trace.path);
        if (
          !input.startsWith(runDir + path.sep) ||
          hash(await fs.readFile(input)) !== trace.sha256
        ) {
          throw new Error("Trace changed or leaves the bundle");
        }
        const relative = `traces/${index === 0 ? c.id : `${c.id}-${index + 1}`}.zip`;
        const target = path.join(runDir, relative);
        if (input !== target) await fs.copyFile(input, target);
        packagedTraces.push({ path: relative, sha256: trace.sha256 });
      }
      c.raw.traces = packagedTraces;
    }
  }
  const maxRate = Math.floor((maxBytes * 8 * 0.9) / time);
  if (maxRate < 500_000) {
    throw new Error("Video budget too small for readable scoped capture; narrow the scope or increase it");
  }
  const candidate = path.join(tempDir, "candidate.mp4");
  await encodeVideo({
    clips, outFile: candidate, maxRate,
    theme: { ...defaultTheme, canvas: { width, height, fps } },
  });
  const bytes = (await fs.stat(candidate)).size;
  if (bytes > maxBytes) throw new Error("Video exceeds budget; adjust scope or budget");
  const { durationSeconds: duration } = await probe(candidate);
  await fs.rename(candidate, output);
  const retention: RetentionMode = keepDebug ? "debug" : "compact-pending-cleanup";
  const review: PackagedReviewMetadata = {
    path: "review.mp4",
    bytes,
    duration,
    sha256: hash(await fs.readFile(output)),
    maxBytes,
    source: "native-video",
    encoding: "H.264/yuv420p, no audio",
    processing: "one encode; no idle scan or per-clip intermediates",
    editing: "Scoped native capture joined with case cards; no content trimming",
    retention,
    mapping,
    ...(contract.baseURL === undefined ? {} : { isolation: externalNotice(contract.baseURL) }),
  };
  await writeJSON(path.join(runDir, "review.json"), review);
  result.raw.review = { path: review.path, bytes, sha256: review.sha256 };
  result.raw.retention = retention;
  await writeJSON(path.join(runDir, "result.json"), result.raw);
  if (!keepDebug) await finalizeCompact(runDir, result, review);
  return review;
}

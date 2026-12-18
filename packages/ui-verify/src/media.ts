import fs from "node:fs/promises";
import path from "node:path";
import { readJSON, writeJSON, hash } from "./core.ts";
import { encodeClips, type Clip } from "./encode.ts";
import {
  frameClip,
  launchChromium,
  readRecording,
  renderProvenance,
  renderReplayFrames,
} from "./render-video.ts";
import type { Browser } from "@playwright/test";
import { array } from "./schema.ts";
import {
  isRecord,
  recordedTraceSchema,
  recordedVideoSchema,
  reviewMappingEntrySchema,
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
  replay?: {
    files?: { events?: string };
    sha256?: { events?: string };
  };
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
  root?: string;
  hasReplay: boolean;
  viewport: { width: number; height: number };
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
    const replay = isRecord(item.replay)
      ? {
          files: isRecord(item.replay.files)
            ? {
                events:
                  typeof item.replay.files.events === "string"
                    ? item.replay.files.events
                    : undefined,
              }
            : undefined,
          sha256: isRecord(item.replay.sha256)
            ? {
                events:
                  typeof item.replay.sha256.events === "string"
                    ? item.replay.sha256.events
                    : undefined,
              }
            : undefined,
        }
      : undefined;
    return {
      id: item.id,
      outcome: item.outcome,
      videos,
      traces,
      ...(replay !== undefined ? { replay } : {}),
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
  return {
    root: typeof raw.root === "string" ? raw.root : undefined,
    hasReplay: Boolean(raw.profile.replay),
    viewport,
  };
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
    ...(typeof raw.renderSeconds === "number" ? { renderSeconds: raw.renderSeconds } : {}),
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
  const rrweb = contract.hasReplay;
  const clips: Clip[] = [];
  let browser: Browser | undefined;
  let renderMs = 0;
  try {
    for (const c of result.cases) {
      // rrweb profiles are rendered from their replays; native video is only for profiles without rrweb.
      const sources: Clip[] = [];
      const eventsPath = c.replay?.files?.events;
      if (rrweb && eventsPath) {
        const began = Date.now();
        const source = { path: eventsPath, sha256: c.replay?.sha256?.events };
        const recording = await readRecording(
          path.resolve(runDir, source.path),
          source.sha256,
          runDir,
        );
        browser ??= await launchChromium(contract.root);
        const rendered = await renderReplayFrames(browser, recording, path.join(tempDir, c.id));
        sources.push(...rendered.map((clip) => frameClip(c.id, clip, source)));
        renderMs += Date.now() - began;
      }
      for (const source of c.videos) {
        const input = path.resolve(runDir, source.path);
        if (
          !input.startsWith(runDir + path.sep) ||
          hash(await fs.readFile(input)) !== source.sha256
        ) {
          throw new Error("Recording changed or leaves the bundle");
        }
        sources.push({
          kind: "video",
          caseId: c.id,
          input: ["-i", input],
          duration: source.duration,
          details: {
            source: source.path,
            sourceSha256: source.sha256,
            sourceStart: 0,
            sourceEnd: source.duration,
          },
        });
      }
      if (c.traces.length) {
        if (!/^[A-Z][A-Z0-9_-]*$/.test(c.id)) {
          throw new Error(`Invalid case ID for trace archive: ${c.id}`);
        }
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
          packagedTraces.push({ path: relative, sha256: trace.sha256, retained: true });
        }
        c.raw.traces = packagedTraces;
        const primary = packagedTraces[0];
        if (primary) c.raw.trace = primary.path;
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
  });
  await fs.rename(candidate, output);
  const retention: RetentionMode = keepDebug ? "debug" : "compact-pending-cleanup";
  const review: PackagedReviewMetadata = {
    path: "review.mp4",
    bytes,
    duration,
    sha256: hash(await fs.readFile(output)),
    maxBytes,
    ...(rrweb
      ? { source: "rrweb-replay", ...renderProvenance, renderSeconds: renderMs / 1000 }
      : {
          source: "native-video",
          encoding: "H.264/yuv420p, no audio",
          processing: "one encode; no idle scan or per-clip intermediates",
          editing: "Scoped native capture joined with case cards; no content trimming",
        }),
    retention,
    mapping,
  };
  await writeJSON(path.join(runDir, "review.json"), review);
  result.raw.review = { path: review.path, bytes, sha256: review.sha256 };
  result.raw.retention = retention;
  await writeJSON(path.join(runDir, "result.json"), result.raw);
  if (!keepDebug) await finalizeCompact(runDir, result, review);
  return review;
}

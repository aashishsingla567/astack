import fs from "node:fs/promises";
import path from "node:path";
import type { Browser } from "@playwright/test";
import { writeJSON } from "../fsutil.ts";
import { command, formatBytes, hash, isErrnoCode, readJSON, spawnOwned, VERB_CAPS_MS, withCap } from "../proc.ts";
import { launchChromium } from "../project.ts";
import {
  ffprobeVideoSchema,
  packageResultSchema,
  packagedReviewMetadataSchema,
  parse,
  renderReportSchema,
  type PackageResult,
  type PackagedReviewMetadata,
  type RenderReport,
  type RetentionMode,
} from "../schemas.ts";
import { errorMessage } from "../util.ts";
import {
  DEFAULT_FPS,
  MAX_FPS,
  MIN_FPS,
  DEFAULT_END_HOLD_MS,
  inactivePeriodThreshold,
  skipPlayMs,
  type RenderTiming,
} from "./frames.ts";
import {
  prepareRenderPlan,
  renderFrameStream,
  type RenderCaseInput,
  type RenderSessionOptions,
} from "./session.ts";

export { DEFAULT_FPS, DEFAULT_FPS as renderFps };

export interface VideoProbeSummary {
  duration: number;
  nbFrames: number;
}

/** Validates ffprobe JSON output and asserts `nb_frames == plannedFrames` and positive duration. */
export function assertVideoProbe(probeRaw: unknown, plannedFrames: number): VideoProbeSummary {
  const probe = parse(ffprobeVideoSchema, probeRaw, "ffprobe output");
  const duration = Number(probe.format.duration);
  if (!(duration > 0)) {
    throw new Error("Final video is empty");
  }
  const stream = probe.streams[0];
  if (!stream || stream.nb_frames === undefined) {
    throw new Error(`ffprobe missing nb_frames (expected ${plannedFrames})`);
  }
  const nbFrames = Number(stream.nb_frames);
  if (!Number.isInteger(nbFrames)) {
    throw new Error(`Invalid ffprobe nb_frames: ${String(stream.nb_frames)}`);
  }
  if (nbFrames !== plannedFrames) {
    throw new Error(`Encoded frame count mismatch: expected ${plannedFrames}, got ${nbFrames}`);
  }
  return { duration, nbFrames };
}

/** Probes `videoPath` with ffprobe (or injected `probe`) and asserts `nb_frames == plannedFrames`. */
export async function verifyEncodedVideo(
  videoPath: string,
  plannedFrames: number,
  {
    signal,
    probe,
  }: {
    signal?: AbortSignal;
    probe?: (filePath: string, signal?: AbortSignal) => Promise<unknown>;
  } = {},
): Promise<VideoProbeSummary> {
  signal?.throwIfAborted();
  const raw = probe
    ? await probe(videoPath, signal)
    : JSON.parse(
        (
          await command(
            [
              "ffprobe",
              "-v",
              "error",
              "-select_streams",
              "v:0",
              "-show_entries",
              "format=duration:stream=codec_name,nb_frames",
              "-of",
              "json",
              videoPath,
            ],
            { signal },
          )
        ).stdout,
      );
  return assertVideoProbe(raw, plannedFrames);
}

/** Computes the target H.264 maxrate from the run's byte budget and planned duration. */
export function computeMaxBitrate(
  maxBytes: number,
  plannedFrames: number,
  fps: number,
): number {
  const durationSeconds = plannedFrames / fps;
  if (!(durationSeconds > 0)) {
    throw new Error("Cannot encode zero frames");
  }
  const bitrate = Math.floor((maxBytes * 8 * 0.9) / durationSeconds);
  if (bitrate < 500_000) {
    throw new Error(
      "Video budget too small for readable scoped capture; narrow the scope or increase it",
    );
  }
  return bitrate;
}

export interface EncodeSessionOptions {
  outPath: string;
  fps?: number;
  width: number;
  height: number;
  plannedFrames: number;
  maxBytes?: number;
  signal?: AbortSignal;
  probe?: (filePath: string, signal?: AbortSignal) => Promise<unknown>;
}

/**
 * Streams PNG buffers into a single `ffmpeg -f image2pipe -c:v png` process using the
 * `review` H.264 profile (yuv420p, veryfast, CRF 23, bt709 tags, faststart) and checks
 * byte budget + `ffprobe nb_frames == plannedFrames`.
 */
export async function encodePngPipe(
  options: EncodeSessionOptions,
  produceFrames: (writeFrame: (png: Buffer) => Promise<void>) => Promise<void>,
): Promise<{ path: string; bytes: number; duration: number; nbFrames: number }> {
  const {
    outPath,
    fps = DEFAULT_FPS,
    width,
    height,
    plannedFrames,
    maxBytes = 8_000_000,
    signal,
    probe,
  } = options;
  signal?.throwIfAborted();

  if (!Number.isInteger(fps) || fps < MIN_FPS || fps > MAX_FPS) {
    throw new Error(`fps must be an integer (${MIN_FPS}-${MAX_FPS}), got ${fps}`);
  }
  if (!Number.isInteger(plannedFrames) || plannedFrames < 1) {
    throw new Error("Cannot encode zero planned frames");
  }

  const bitrate = computeMaxBitrate(maxBytes, plannedFrames, fps);
  const resolvedOut = path.resolve(outPath);
  await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
  const tempOut = `${resolvedOut}.${process.pid}.${Date.now()}.tmp.mp4`;

  const needsEvenPad = width % 2 !== 0 || height % 2 !== 0;
  const ffmpegArgs = [
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "image2pipe",
    "-c:v",
    "png",
    "-framerate",
    String(fps),
    "-i",
    "-",
    ...(needsEvenPad ? ["-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2"] : []),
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
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-movflags",
    "+faststart",
    tempOut,
  ];

  const proc = spawnOwned({ command: ffmpegArgs, stdin: "pipe" });
  const stdin = proc.stdin;
  if (!stdin) {
    await proc.stop();
    throw new Error("ffmpeg stdin stream unavailable");
  }

  let stdinClosed = false;
  let pipeError: Error | null = null;
  const onPipeError = (err: Error) => {
    pipeError ??= err;
  };
  const onPipeClose = () => {
    stdinClosed = true;
  };
  stdin.on("error", onPipeError);
  stdin.on("close", onPipeClose);

  const onAbort = () => {
    stdin.destroy();
    void proc.stop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  let writtenFrames = 0;
  let renamed = false;

  const writeFrame = async (png: Buffer): Promise<void> => {
    signal?.throwIfAborted();
    if (pipeError) throw pipeError;
    if (stdinClosed || proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(
        `ffmpeg exited early (${proc.exitCode ?? proc.signalCode}): ${proc.tail()}`,
      );
    }
    const ok = stdin.write(png);
    writtenFrames++;
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          stdin.off("drain", onDrain);
          stdin.off("error", onError);
          stdin.off("close", onClose);
          signal?.removeEventListener("abort", onAbortWait);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error(`ffmpeg closed stdin while encoding: ${proc.tail()}`));
        };
        const onAbortWait = () => {
          cleanup();
          reject(
            signal?.reason instanceof Error ? signal.reason : new Error("Encoding aborted"),
          );
        };
        stdin.once("drain", onDrain);
        stdin.once("error", onError);
        stdin.once("close", onClose);
        signal?.addEventListener("abort", onAbortWait, { once: true });
      });
    }
  };

  try {
    await produceFrames(writeFrame);
    signal?.throwIfAborted();
    if (writtenFrames !== plannedFrames) {
      throw new Error(
        `Frame producer emitted ${writtenFrames} frames, expected ${plannedFrames}`,
      );
    }
    if (!stdinClosed) {
      await new Promise<void>((resolve) => {
        const onError = (err: Error) => {
          pipeError ??= err;
          stdin.off("error", onError);
          resolve();
        };
        stdin.once("error", onError);
        stdin.end(() => {
          stdin.off("error", onError);
          resolve();
        });
      });
    }

    const exit = await proc.wait();
    signal?.throwIfAborted();
    if (exit.code !== 0) {
      throw new Error(
        `Command ffmpeg failed (${exit.code ?? exit.signal}): ${exit.stderr.slice(-1800)}`,
      );
    }
    if (pipeError && !isErrnoCode(pipeError, "EPIPE")) {
      throw pipeError;
    }

    const bytes = (await fs.stat(tempOut)).size;
    if (bytes > maxBytes) {
      throw new Error(
        "Video exceeds budget; adjust scope/budget rather than repeatedly encoding",
      );
    }

    const verified = await verifyEncodedVideo(tempOut, plannedFrames, { signal, probe });
    await fs.rename(tempOut, resolvedOut);
    renamed = true;
    return {
      path: resolvedOut,
      bytes,
      duration: verified.duration,
      nbFrames: verified.nbFrames,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stdin.off("error", onPipeError);
    stdin.off("close", onPipeClose);
    if (!renamed) {
      if (proc.exitCode === null && proc.signalCode === null) {
        stdin.destroy();
        await proc.stop();
      }
      await fs.rm(tempOut, { force: true });
    }
  }
}

function buildEditingDescription(timing: RenderTiming, fps: number): string {
  if (timing === "real") {
    return `Reconstructed from the rrweb recording, not browser pixels; linear ${fps} fps replay timing with ${DEFAULT_END_HOLD_MS}ms end hold`;
  }
  return `Reconstructed from the rrweb recording, not browser pixels; stretches with no user input for over ${inactivePeriodThreshold}ms are sampled over ${skipPlayMs}ms each with "+Ns skipped" badge and ${DEFAULT_END_HOLD_MS}ms end hold`;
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

async function readOptionalStrictJSON(filePath: string): Promise<unknown | null> {
  try {
    return await readJSON(filePath);
  } catch (error: unknown) {
    if (isErrnoCode(error, "ENOENT")) return null;
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid ${filePath}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export interface PackageVideoResult {
  review: PackagedReviewMetadata;
  render: RenderReport;
}

/**
 * Renders every case in `runDir` through the single render page, pipes PNGs to ffmpeg,
 * writes `review.mp4`, `review.json`, and `render.json`, and updates `result.json`.
 */
export async function packageVideo(
  runDir: string,
  maxBytes = 8_000_000,
  options: {
    keepDebug?: boolean;
    fps?: number;
    timing?: RenderTiming;
    signal?: AbortSignal;
    settleTimeoutMs?: number;
    browser?: Browser;
    installAssetRoutes?: RenderSessionOptions["installAssetRoutes"];
  } = {},
): Promise<PackageVideoResult> {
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
    return await assembleRunVideo(runDir, maxBytes, options);
  } finally {
    await lock.close();
    await fs.rm(lockPath, { force: true });
  }
}

async function assembleRunVideo(
  runDir: string,
  maxBytes: number,
  options: {
    keepDebug?: boolean;
    fps?: number;
    timing?: RenderTiming;
    signal?: AbortSignal;
    settleTimeoutMs?: number;
    browser?: Browser;
    installAssetRoutes?: RenderSessionOptions["installAssetRoutes"];
  },
): Promise<PackageVideoResult> {
  const { keepDebug = false, fps, timing, signal, settleTimeoutMs, installAssetRoutes } = options;
  signal?.throwIfAborted();

  if (!Number.isInteger(maxBytes) || maxBytes < 100_000 || maxBytes > 100_000_000) {
    throw new Error("Video size budget must be 100KB-100MB");
  }
  const effectiveFps = fps ?? DEFAULT_FPS;
  if (!Number.isInteger(effectiveFps) || effectiveFps < MIN_FPS || effectiveFps > MAX_FPS) {
    throw new Error(`fps must be an integer (${MIN_FPS}-${MAX_FPS})`);
  }
  const effectiveTiming: RenderTiming = timing ?? "skip-idle";

  const result = parse(
    packageResultSchema,
    await readJSON(path.join(runDir, "result.json")),
    "result.json",
  );
  if (
    result.runDir !== (await fs.realpath(runDir)) ||
    result.id !== path.basename(runDir) ||
    !/^(?:\d+-[a-f0-9]{8}|\d{8}-\d{4}-[a-f0-9]{4,8})$/.test(result.id)
  ) {
    throw new Error("Bundle identity mismatch; refusing packaging or cleanup");
  }

  const reviewPath = path.join(runDir, "review.json");
  const renderPath = path.join(runDir, "render.json");
  const rawPriorReview = await readOptionalStrictJSON(reviewPath);
  const priorReview =
    rawPriorReview === null
      ? null
      : parse(packagedReviewMetadataSchema, rawPriorReview, reviewPath);
  const rawPriorRender = await readOptionalStrictJSON(renderPath);
  const priorRender =
    rawPriorRender === null ? null : parse(renderReportSchema, rawPriorRender, renderPath);

  const output = path.join(runDir, "review.mp4");
  const existingBytes = await fs.readFile(output).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return null;
    throw error;
  });

  if (
    fps === undefined &&
    timing === undefined &&
    priorReview &&
    priorRender &&
    existingBytes &&
    hash(existingBytes) === priorReview.sha256 &&
    priorReview.bytes <= maxBytes
  ) {
    if (keepDebug && priorReview.retention !== "debug") {
      throw new Error(
        "Temporary sources were already removed; rerun with --keep-debug to retain them",
      );
    }
    if (
      !keepDebug &&
      (priorReview.retention === "compact" || priorReview.retention === "compact-pending-cleanup")
    ) {
      await finalizeCompact(runDir, result, priorReview);
    }
    return { review: priorReview, render: priorRender };
  }

  if (result.cases.length === 0) {
    throw new Error("No cases or replays to render");
  }

  const caseInputs: RenderCaseInput[] = [];
  for (const item of result.cases) {
    const files = item.replay?.files;
    const shaObj = item.replay?.sha256;
    const rel = files?.bundle ?? files?.events;
    if (!rel) {
      caseInputs.push({
        caseId: item.id,
        outcome: item.outcome,
        source: {
          version: 1,
          provider: "rrweb",
          documents: [],
        },
      });
      continue;
    }
    const resolved = path.resolve(runDir, rel);
    const sha = files?.bundle !== undefined ? shaObj?.bundle : shaObj?.events;
    caseInputs.push({
      caseId: item.id,
      outcome: item.outcome,
      source: resolved,
      within: runDir,
      ...(sha !== undefined ? { sha256: sha } : {}),
    });
  }

  const prepared = await prepareRenderPlan(caseInputs, {
    fps: effectiveFps,
    timing: effectiveTiming,
    signal,
  });

  const ownBrowser = options.browser === undefined;
  const browser = options.browser ?? (await launchChromium(result.root));
  let sessionResult: Awaited<ReturnType<typeof renderFrameStream>> | undefined;
  let encoded: Awaited<ReturnType<typeof encodePngPipe>> | undefined;

  try {
    encoded = await encodePngPipe(
      {
        outPath: output,
        fps: effectiveFps,
        width: prepared.width,
        height: prepared.height,
        plannedFrames: prepared.plan.steps.length,
        maxBytes,
        signal,
      },
      async (writeFrame) => {
        sessionResult = await renderFrameStream(browser, prepared, writeFrame, {
          settleTimeoutMs,
          signal,
          installAssetRoutes,
        });
      },
    );
  } finally {
    if (ownBrowser) {
      await browser.close().catch((closeErr: unknown) => {
        // Only suppress browser teardown errors if we already failed; otherwise surface.
        if (encoded) throw closeErr;
        process.stderr.write(`Chromium close warning: ${errorMessage(closeErr)}\n`);
      });
    }
  }

  if (!sessionResult) {
    throw new Error("Render session produced no summary");
  }

  const renderReport = parse(
    renderReportSchema,
    {
      version: 1,
      runId: result.id,
      fps: effectiveFps,
      frames: prepared.plan.steps.length,
      assetMisses: sessionResult.assetMisses,
      unsettled: sessionResult.unsettled,
    },
    "render.json",
  );
  await writeJSON(renderPath, renderReport);

  const retention: RetentionMode = keepDebug ? "debug" : "compact-pending-cleanup";
  const review = parse(
    packagedReviewMetadataSchema,
    {
      path: "review.mp4",
      bytes: encoded.bytes,
      duration: encoded.duration,
      sha256: hash(await fs.readFile(output)),
      maxBytes,
      source: "rrweb-replay",
      encoding: "H.264/yuv420p, bt709, no audio",
      processing: `rrweb replay rendered at ${effectiveFps} fps on a stepped replay clock, then one encode`,
      editing: buildEditingDescription(effectiveTiming, effectiveFps),
      renderSeconds: sessionResult.renderSeconds,
      retention,
      fps: effectiveFps,
      timing: effectiveTiming,
      mapping: prepared.plan.mapping,
      frames: prepared.plan.reviewFrames,
    },
    "review.json",
  );
  await writeJSON(reviewPath, review);

  const nextResult: PackageResult = {
    ...result,
    review: { path: review.path, bytes: review.bytes, sha256: review.sha256 },
    retention,
  };
  await writeJSON(path.join(runDir, "result.json"), nextResult);
  if (!keepDebug) {
    await finalizeCompact(runDir, nextResult, review);
  }
  return { review, render: renderReport };
}

export interface RunVideoOptions {
  runDir: string;
  timing?: RenderTiming;
  fps?: number;
  maxBytes?: number;
  keepDebug?: boolean;
  settleTimeoutMs?: number;
  capMs?: number | null;
  browser?: Browser;
  installAssetRoutes?: RenderSessionOptions["installAssetRoutes"];
}

export interface RunVideoResult {
  exitCode: 0 | 2;
  runDir: string;
  lines: string[];
  text: string;
  review: PackagedReviewMetadata;
  render: RenderReport;
}

/** Runs `video` packaging under the verb cap and formats verdict lines and exit code. */
export async function runVideo(options: RunVideoOptions): Promise<RunVideoResult> {
  const runDir = path.resolve(options.runDir);
  const maxBytes = options.maxBytes ?? 8_000_000;
  const capMs = options.capMs === undefined ? VERB_CAPS_MS.video : options.capMs;

  return withCap(capMs, async (signal) => {
    const { review, render } = await packageVideo(runDir, maxBytes, {
      keepDebug: options.keepDebug === true,
      ...(options.fps !== undefined ? { fps: options.fps } : {}),
      ...(options.timing !== undefined ? { timing: options.timing } : {}),
      ...(options.settleTimeoutMs !== undefined
        ? { settleTimeoutMs: options.settleTimeoutMs }
        : {}),
      ...(options.browser !== undefined ? { browser: options.browser } : {}),
      ...(options.installAssetRoutes !== undefined
        ? { installAssetRoutes: options.installAssetRoutes }
        : {}),
      signal,
    });
    const videoFile = path.join(runDir, review.path);
    const notes: string[] = [];
    if (render.assetMisses.length > 0) {
      notes.push(
        `NOTE ${render.assetMisses.length} off-route asset ${render.assetMisses.length === 1 ? "request" : "requests"} aborted (recorded in render.json)`,
      );
    }
    for (const item of render.unsettled.slice(0, 5)) {
      notes.push(`NOTE frame ${item.frame} unsettled: ${item.reason}`);
    }
    if (render.unsettled.length > 5) {
      notes.push(`NOTE ${render.unsettled.length - 5} more unsettled frames in render.json`);
    }
    const exitCode: 0 | 2 = render.unsettled.length > 0 ? 2 : 0;
    const lines = [
      `FILE ${videoFile}`,
      ...notes,
      `RUN ${runDir}  ${formatBytes(review.bytes)}, ${review.duration.toFixed(1)}s, ${render.assetMisses.length} asset misses`,
      exitCode === 0
        ? "RESULT 1 video encoded"
        : `RESULT undecidable (${render.unsettled.length} unsettled ${render.unsettled.length === 1 ? "frame" : "frames"})`,
    ];
    return {
      exitCode,
      runDir,
      lines,
      text: lines.join("\n"),
      review,
      render,
    };
  });
}

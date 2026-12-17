#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { trimErrorDetail } from "./capture/reporter.ts";
import { runCheck, runLook, runRecord } from "./check.ts";
import { packageVideo } from "./media.ts";
import { VERB_CAPS_MS, command, isErrnoCode, withCap } from "./proc.ts";
import {
  initProjectConfig,
  loadProjectConfig,
  resolvePlaywright,
  rrwebAssets,
} from "./project.ts";
import { publish } from "./publish.ts";
import { errorMessage } from "./schema.ts";

type DoctorTarget = "check" | "video" | "publish" | "walkthrough";

interface VerbResult {
  exitCode: 0 | 1 | 2;
  lines: string[];
  json: Record<string, unknown>;
}

interface VerbSpec {
  summary: string;
  usage: string;
  run: (args: string[]) => Promise<VerbResult>;
}

const HELP_TEXT = `ui-verify 0.1.0

Usage: ui-verify <verb> [options]

Verbs:
  check [files...] [--grep PATTERN] [--url URL] [--config FILE] [--root DIR]
      Run Playwright tests with recording on and print verdict lines.
  look [path] [--url URL] [--config FILE] [--root DIR] [--max-lines N]
      Open a page against the owned server and print its ARIA tree and grids.
  record --url URL [--out DIR] [--root DIR]
      Open headed Chromium with recording attached until closed or SIGINT.
  init [dir] [--root DIR]
      Draft ui-verify.json in the project directory.
  doctor [--for check|video|publish|walkthrough] [--root DIR]
      Verify the runtime and external tools needed for a verb.
  video <run> [--timing skip-idle|real] [--fps N] [--dpr N] [--max-bytes N] [--keep-debug]
      Render review.mp4 and review.json from a recorded run directory.
  open <run|file>
      Open a rendered review video locally (for humans).
  publish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]
      Upload review.mp4 and update one evidence comment on a GitHub PR.
  clean [target] [--bundles] [--root DIR] [--run DIR]
      Delete rendered media (or full run bundles with --bundles).

Global options: --json (print one JSON object), -h/--help`;

function parsePositiveInt(raw: string, flag: string, min = 1, max?: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max !== undefined ? `${min}-${max}` : `>= ${min}`;
    throw new Error(`--${flag} must be an integer (${range})`);
  }
  return value;
}

function requiredOption(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`--${flag} is required`);
  return value;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function probeBinary(
  binary: string,
  probeArgs: string[],
): Promise<{ available: boolean; version: string | null; detail?: string }> {
  try {
    const res = await command([binary, ...probeArgs], { allowFailure: true });
    if (res.code !== 0) {
      return {
        available: false,
        version: null,
        detail: res.stderr.trim() || `exit ${res.code ?? res.signal ?? "unknown"}`,
      };
    }
    const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
    return { available: true, version: firstLine };
  } catch (error) {
    return { available: false, version: null, detail: errorMessage(error) };
  }
}

async function runDoctor(args: string[]): Promise<VerbResult> {
  const { values } = parseArgs({
    args,
    options: {
      for: { type: "string" },
      root: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  const targetRaw = values.for ?? "check";
  if (
    targetRaw !== "check" &&
    targetRaw !== "video" &&
    targetRaw !== "publish" &&
    targetRaw !== "walkthrough"
  ) {
    throw new Error("--for must be one of: check, video, publish, walkthrough");
  }
  const target: DoctorTarget = targetRaw;
  const root = path.resolve(values.root ?? process.cwd());

  return withCap(VERB_CAPS_MS.doctor, async () => {
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    const node = await probeBinary("node", ["--version"]);
    checks.push({
      name: "node",
      ok: node.available,
      detail: node.available ? (node.version ?? process.version) : (node.detail ?? "not found"),
    });

    if (target !== "publish") {
      try {
        const assets = rrwebAssets();
        await fs.access(assets.scriptPath);
        await fs.access(assets.stylePath);
        await fs.access(assets.notices);
        checks.push({ name: "rrweb", ok: true, detail: assets.version });
      } catch (error) {
        checks.push({ name: "rrweb", ok: false, detail: errorMessage(error) });
      }

      try {
        const pw = resolvePlaywright(root);
        const browserPath = pw.chromium.executablePath();
        await fs.access(browserPath);
        checks.push({ name: "playwright", ok: true, detail: `${pw.version} (chromium)` });
      } catch (error) {
        checks.push({ name: "playwright", ok: false, detail: errorMessage(error) });
      }
    }

    if (target === "video" || target === "walkthrough") {
      for (const tool of ["ffmpeg", "ffprobe"] as const) {
        const res = await probeBinary(tool, ["-version"]);
        checks.push({
          name: tool,
          ok: res.available,
          detail: res.available ? (res.version ?? "available") : (res.detail ?? "not found"),
        });
      }
    }

    if (target === "publish") {
      const gh = await probeBinary("gh", ["--version"]);
      checks.push({
        name: "gh",
        ok: gh.available,
        detail: gh.available ? (gh.version ?? "available") : (gh.detail ?? "not found"),
      });
    }

    const passed = checks.filter((c) => c.ok).length;
    const failed = checks.length - passed;
    const exitCode: 0 | 2 = failed === 0 ? 0 : 2;
    const lines = [
      ...checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name} (${c.detail})`),
      `RESULT ${passed} passed${failed > 0 ? `, ${failed} failed` : ""}`,
    ];
    return {
      exitCode,
      lines,
      json: {
        status: exitCode === 0 ? "ok" : "error",
        exitCode,
        target,
        root,
        runtime: {
          active: process.versions.bun ? "bun" : "node",
          node,
          ...(process.versions.bun ? { bun: process.versions.bun } : {}),
        },
        checks,
      },
    };
  });
}

async function runInit(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      root: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const root = path.resolve(values.root ?? positionals[0] ?? process.cwd());
  return withCap(VERB_CAPS_MS.init, async () => {
    const created = await initProjectConfig(root);
    const lines = [
      `FILE ${created.configPath}`,
      "NOTE Fill serve (with {PORT}) and identityHeader before running check.",
      "RESULT 1 file created",
    ];
    return {
      exitCode: 0,
      lines,
      json: {
        exitCode: 0,
        configPath: created.configPath,
        config: created.config,
      },
    };
  });
}

async function runLookVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      config: { type: "string" },
      root: { type: "string" },
      "max-lines": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const targetPath = positionals[0] ?? "/";
  const maxLines =
    values["max-lines"] !== undefined
      ? parsePositiveInt(values["max-lines"], "max-lines", 1, 2000)
      : undefined;
  const result = await runLook({
    root: values.root,
    configPath: values.config,
    targetPath,
    maxLines,
    explicitUrl: values.url,
  });
  return {
    exitCode: 0,
    lines: result.lines,
    json: {
      exitCode: 0,
      url: result.url,
      grids: result.grids,
      snapshotLines: result.snapshotLines,
      truncatedCount: result.truncatedCount,
    },
  };
}

async function runCheckVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      grep: { type: "string" },
      url: { type: "string" },
      config: { type: "string" },
      root: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const result = await runCheck({
    root: values.root,
    configPath: values.config,
    files: positionals.length > 0 ? positionals : undefined,
    grep: values.grep,
    explicitUrl: values.url,
  });
  return {
    exitCode: result.exitCode,
    lines: result.lines,
    json: {
      exitCode: result.exitCode,
      runId: result.runId,
      runDir: result.runDir,
      counts: result.counts,
      identity: result.identity,
      verdicts: result.verdicts,
    },
  };
}

async function runRecordVerb(args: string[]): Promise<VerbResult> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      out: { type: "string" },
      root: { type: "string" },
      headless: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  const url = requiredOption(values.url, "url");
  const result = await runRecord({
    url,
    outDir: values.out,
    root: values.root,
    headless: values.headless === true,
  });
  const exitCode: 0 | 2 = result.status === "recorded" ? 0 : 2;
  return {
    exitCode,
    lines: result.lines,
    json: {
      exitCode,
      runId: result.runId,
      ...(result.runDir !== undefined ? { runDir: result.runDir } : {}),
      bundleDir: result.bundleDir,
      url: result.url,
      events: result.events,
      documents: result.documents,
      status: result.status,
    },
  };
}

async function runVideoVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      run: { type: "string" },
      timing: { type: "string" },
      fps: { type: "string" },
      dpr: { type: "string" },
      "max-bytes": { type: "string" },
      "keep-debug": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const runInput = positionals[0] ?? values.run;
  if (!runInput) throw new Error("video requires a <run> directory");
  const runDir = path.resolve(runInput);

  let timing: "skip-idle" | "real" | undefined;
  if (values.timing !== undefined) {
    if (values.timing !== "skip-idle" && values.timing !== "real") {
      throw new Error("--timing must be 'skip-idle' or 'real'");
    }
    timing = values.timing;
  }
  const fps =
    values.fps !== undefined ? parsePositiveInt(values.fps, "fps", 1, 60) : undefined;
  if (values.dpr !== undefined) {
    parsePositiveInt(values.dpr, "dpr", 1, 2);
  }
  const maxBytes =
    values["max-bytes"] !== undefined
      ? parsePositiveInt(values["max-bytes"], "max-bytes", 100_000, 100_000_000)
      : 8_000_000;

  return withCap(VERB_CAPS_MS.video, async (signal) => {
    const review = await packageVideo(runDir, maxBytes, {
      keepDebug: values["keep-debug"] === true,
      ...(fps !== undefined ? { fps } : {}),
      ...(timing !== undefined ? { timing } : {}),
      signal,
    });
    const videoFile = path.join(runDir, review.path);
    const lines = [
      `FILE ${videoFile}`,
      `RUN ${runDir}  ${formatBytes(review.bytes)}, ${review.duration.toFixed(1)}s`,
      "RESULT 1 video encoded",
    ];
    return {
      exitCode: 0,
      lines,
      json: {
        exitCode: 0,
        runDir,
        ...review,
      },
    };
  });
}

async function resolveVideoPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const stat = await fs.stat(resolved);
  if (stat.isFile()) return resolved;
  for (const candidate of [
    path.join(resolved, "media", "review.mp4"),
    path.join(resolved, "review.mp4"),
  ]) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }
  throw new Error(`No review video found at ${resolved}; run "ui-verify video <run>" first`);
}

async function runOpenVerb(args: string[]): Promise<VerbResult> {
  const { positionals } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const target = positionals[0];
  if (!target) throw new Error("open requires a <run> directory or video file path");
  const videoPath = await resolveVideoPath(target);
  const opener =
    process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  let opened = false;
  if (opener) {
    await command([opener, videoPath]);
    opened = true;
  }
  const lines = [
    `FILE ${videoPath}`,
    ...(opened ? [] : ["NOTE Open this video with your local player."]),
    `RESULT ${opened ? "1 video opened" : "1 video ready"}`,
  ];
  return {
    exitCode: 0,
    lines,
    json: {
      exitCode: 0,
      file: videoPath,
      opened,
    },
  };
}

async function runPublishVerb(args: string[]): Promise<VerbResult> {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "string" },
      pr: { type: "string" },
      "allow-candidate": { type: "boolean" },
      "allow-incomplete": { type: "boolean" },
      "max-upload-bytes": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  const runDir = path.resolve(requiredOption(values.run, "run"));
  const prUrl = requiredOption(values.pr, "pr");
  const maxUploadBytes =
    values["max-upload-bytes"] !== undefined
      ? parsePositiveInt(values["max-upload-bytes"], "max-upload-bytes", 100_000, 100_000_000)
      : undefined;

  return withCap(VERB_CAPS_MS.publish, async () => {
    const receipt = await publish(runDir, prUrl, {
      allowCandidate: values["allow-candidate"] === true,
      allowIncomplete: values["allow-incomplete"] === true,
      ...(maxUploadBytes !== undefined ? { maxUploadBytes } : {}),
    });
    const target = receipt.commentURL ?? `comment #${receipt.commentId}`;
    const lines = [
      `PASS ${target}`,
      `RUN ${runDir}  ${receipt.status}`,
      "RESULT 1 comment published",
    ];
    return {
      exitCode: 0,
      lines,
      json: {
        exitCode: 0,
        ...receipt,
      },
    };
  });
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function isRunDir(dir: string): Promise<boolean> {
  for (const marker of ["result.json", "verdicts.jsonl", "cases", "media", "review.mp4"]) {
    if (await exists(path.join(dir, marker))) return true;
  }
  return false;
}

async function cleanSingleRun(runDir: string, bundles: boolean): Promise<string[]> {
  if (await exists(path.join(runDir, ".packaging.lock"))) {
    return [];
  }
  if (bundles) {
    await fs.rm(runDir, { recursive: true, force: true });
    return [runDir];
  }
  const removed: string[] = [];
  for (const rel of ["media", "review", "review.mp4", "review.json", "render.json"]) {
    const target = path.join(runDir, rel);
    if (await exists(target)) {
      await fs.rm(target, { recursive: true, force: true });
      removed.push(target);
    }
  }
  return removed;
}

async function resolveArtifactsRoot(rootDir: string): Promise<string> {
  try {
    const loaded = await loadProjectConfig(rootDir);
    return path.resolve(loaded.root, loaded.config.artifactsDir);
  } catch (error) {
    if (errorMessage(error).includes("Missing ui-verify.json")) {
      return path.join(path.resolve(rootDir), ".ui-verify", "runs");
    }
    throw error;
  }
}

async function runCleanVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      bundles: { type: "boolean" },
      root: { type: "string" },
      run: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  const bundles = values.bundles === true;

  return withCap(VERB_CAPS_MS.clean, async () => {
    const removed: string[] = [];
    const explicitRun = values.run ?? positionals[0];
    if (explicitRun && !values.root) {
      const target = path.resolve(explicitRun);
      if (await isRunDir(target)) {
        removed.push(...(await cleanSingleRun(target, bundles)));
      } else {
        const artifactsRoot = await resolveArtifactsRoot(target);
        const entries = await fs.readdir(artifactsRoot, { withFileTypes: true }).catch((error: unknown) => {
          if (isErrnoCode(error, "ENOENT")) return [];
          throw error;
        });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          removed.push(...(await cleanSingleRun(path.join(artifactsRoot, entry.name), bundles)));
        }
      }
    } else {
      const artifactsRoot = await resolveArtifactsRoot(values.root ?? process.cwd());
      const entries = await fs.readdir(artifactsRoot, { withFileTypes: true }).catch((error: unknown) => {
        if (isErrnoCode(error, "ENOENT")) return [];
        throw error;
      });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        removed.push(...(await cleanSingleRun(path.join(artifactsRoot, entry.name), bundles)));
      }
    }

    const lines = [
      ...(removed.length > 0 ? removed.map((p) => `FILE ${p}`) : ["NOTE nothing to clean"]),
      `RESULT ${removed.length} removed`,
    ];
    return {
      exitCode: 0,
      lines,
      json: {
        exitCode: 0,
        bundles,
        removed,
      },
    };
  });
}

const VERBS = {
  check: {
    summary: "Run Playwright checks with recording on",
    usage: "check [files...] [--grep PATTERN] [--url URL] [--config FILE] [--root DIR]",
    run: runCheckVerb,
  },
  look: {
    summary: "Print ARIA snapshot and grid summary for a page",
    usage: "look [path] [--url URL] [--config FILE] [--root DIR] [--max-lines N]",
    run: runLookVerb,
  },
  record: {
    summary: "Record a manual headed Chromium session",
    usage: "record --url URL [--out DIR] [--root DIR]",
    run: runRecordVerb,
  },
  init: {
    summary: "Draft ui-verify.json in a project",
    usage: "init [dir] [--root DIR]",
    run: runInit,
  },
  doctor: {
    summary: "Check runtime and tool prerequisites",
    usage: "doctor [--for check|video|publish|walkthrough] [--root DIR]",
    run: runDoctor,
  },
  video: {
    summary: "Render review.mp4 and review.json from a run",
    usage: "video <run> [--timing skip-idle|real] [--fps N] [--dpr N] [--max-bytes N]",
    run: runVideoVerb,
  },
  open: {
    summary: "Open rendered review video locally",
    usage: "open <run|file>",
    run: runOpenVerb,
  },
  publish: {
    summary: "Publish review.mp4 to a GitHub PR",
    usage: "publish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]",
    run: runPublishVerb,
  },
  clean: {
    summary: "Delete rendered media or bundles",
    usage: "clean [target] [--bundles] [--root DIR] [--run DIR]",
    run: runCleanVerb,
  },
} as const satisfies Record<string, VerbSpec>;

function isVerbName(value: string): value is keyof typeof VERBS {
  return Object.hasOwn(VERBS, value);
}

function formatErrorLines(message: string): string[] {
  const detail = trimErrorDetail(message);
  const split = detail.split("\n").filter(Boolean);
  if (split.length === 0) return ["ERROR Unknown error", "RESULT undecidable"];
  return [
    `ERROR ${split[0] ?? "Unknown error"}`,
    ...split.slice(1).map((line) => `    ${line}`),
    "RESULT undecidable",
  ];
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const first = rawArgs[0];
  if (!first || first === "help" || first === "--help" || first === "-h") {
    console.log(HELP_TEXT);
    return;
  }

  const rest = rawArgs.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    if (isVerbName(first)) {
      console.log(`ui-verify ${first}: ${VERBS[first].summary}\n\nUsage: ui-verify ${VERBS[first].usage}`);
      return;
    }
    console.log(HELP_TEXT);
    return;
  }

  const wantsJson = rawArgs.includes("--json");
  try {
    if (!isVerbName(first)) {
      throw new Error(`Unknown verb: ${first}. Run "ui-verify --help" for usage.`);
    }
    const result = await VERBS[first].run(rest);
    if (wantsJson) {
      console.log(JSON.stringify(result.json, null, 2));
    } else {
      console.log(result.lines.join("\n"));
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    const message = errorMessage(error);
    if (wantsJson) {
      console.log(
        JSON.stringify(
          {
            exitCode: 2,
            error: trimErrorDetail(message),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatErrorLines(message).join("\n"));
    }
    process.exitCode = 2;
  }
}

await main();

#!/usr/bin/env node
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { trimErrorDetail } from "./capture/reporter.ts";
import { runCheck } from "./check.ts";
import { runLook } from "./look.ts";
import { runVideo } from "./render/encode.ts";
import { MAX_FPS, MIN_FPS } from "./render/frames.ts";
import {
  VERB_CAPS_MS,
  command,
  isErrnoCode,
  isShuttingDown,
  withCap,
} from "./proc.ts";
import {
  initProjectConfig,
  loadProjectConfig,
  resolvePlaywright,
  rrwebAssets,
} from "./project.ts";
import { publish } from "./publish.ts";
import {
  parseDprOption,
  parseOffsetsList,
  runFrames,
  runOpenCase,
  runSteps,
} from "./query.ts";
import { runRecord } from "./record.ts";
import {
  jsonSchemaFor,
  resolveSchemaName,
  schemaNames,
} from "./schemas.ts";
import { errorMessage } from "./util.ts";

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

const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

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

const EXTRA_TOOLS: Record<DoctorTarget, ReadonlyArray<readonly [string, string[]]>> = {
  check: [],
  video: [
    ["ffmpeg", ["-version"]],
    ["ffprobe", ["-version"]],
  ],
  walkthrough: [
    ["ffmpeg", ["-version"]],
    ["ffprobe", ["-version"]],
  ],
  publish: [["gh", ["--version"]]],
};

async function runDoctor(args: string[]): Promise<VerbResult> {
  const { values } = parseArgs({
    args,
    options: {
      for: { type: "string" },
      root: { type: "string" },
      ...GLOBAL_OPTIONS,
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
    const addBinary = async (name: string, probeArgs: string[]) => {
      const res = await probeBinary(name, probeArgs);
      checks.push({
        name,
        ok: res.available,
        detail: res.available ? (res.version ?? "available") : (res.detail ?? "not found"),
      });
      return res;
    };
    const addCheck = async (name: string, probe: () => Promise<string> | string) => {
      try {
        checks.push({ name, ok: true, detail: await probe() });
      } catch (error) {
        checks.push({ name, ok: false, detail: errorMessage(error) });
      }
    };

    const node = await addBinary("node", ["--version"]);
    if (target !== "publish") {
      await addCheck("rrweb", async () => {
        const assets = rrwebAssets();
        await Promise.all([
          fs.access(assets.scriptPath),
          fs.access(assets.stylePath),
          fs.access(assets.notices),
        ]);
        return assets.version;
      });
      await addCheck("playwright", async () => {
        const pw = resolvePlaywright(root);
        await fs.access(pw.chromium.executablePath());
        return `${pw.version} (chromium)`;
      });
    }
    for (const [tool, probeArgs] of EXTRA_TOOLS[target]) {
      await addBinary(tool, probeArgs);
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
      serve: { type: "string" },
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: true,
    strict: true,
  });
  const root = path.resolve(values.root ?? positionals[0] ?? process.cwd());
  return withCap(VERB_CAPS_MS.init, async () => {
    const created = await initProjectConfig(root, {
      ...(values.serve !== undefined ? { serve: values.serve } : {}),
    });
    const lines = [
      `FILE ${created.configPath}`,
      ...(created.config.serve
        ? []
        : ["NOTE Configure serve (with {PORT}) in ui-verify.json or pass --url to check."]),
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
      ...GLOBAL_OPTIONS,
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
      ...GLOBAL_OPTIONS,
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
      ...GLOBAL_OPTIONS,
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
      "max-bytes": { type: "string" },
      "keep-debug": { type: "boolean" },
      ...GLOBAL_OPTIONS,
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
    values.fps !== undefined ? parsePositiveInt(values.fps, "fps", MIN_FPS, MAX_FPS) : undefined;
  const maxBytes =
    values["max-bytes"] !== undefined
      ? parsePositiveInt(values["max-bytes"], "max-bytes", 100_000, 100_000_000)
      : 8_000_000;

  const result = await runVideo({
    runDir,
    maxBytes,
    keepDebug: values["keep-debug"] === true,
    ...(fps !== undefined ? { fps } : {}),
    ...(timing !== undefined ? { timing } : {}),
  });
  return {
    exitCode: result.exitCode,
    lines: result.lines,
    json: {
      exitCode: result.exitCode,
      runDir: result.runDir,
      ...result.review,
      render: result.render,
    },
  };
}

async function runFramesVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      at: { type: "string" },
      dpr: { type: "string" },
      doc: { type: "string" },
      out: { type: "string" },
      root: { type: "string" },
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: true,
    strict: true,
  });
  const casePath = positionals[0];
  if (!casePath) throw new Error("frames requires a <case> bundle or recording path");
  const offsets = parseOffsetsList(requiredOption(values.at, "at"));
  const dpr = values.dpr !== undefined ? parseDprOption(values.dpr) : undefined;
  const doc = values.doc !== undefined ? parsePositiveInt(values.doc, "doc", 0) : undefined;
  const result = await runFrames({
    casePath,
    offsets,
    ...(dpr !== undefined ? { dpr } : {}),
    ...(doc !== undefined ? { doc } : {}),
    ...(values.out !== undefined ? { outDir: values.out } : {}),
    ...(values.root !== undefined ? { root: values.root } : {}),
  });
  return {
    exitCode: result.exitCode,
    lines: result.lines,
    json: {
      exitCode: result.exitCode,
      caseId: result.caseId,
      doc: result.doc,
      dpr: result.dpr,
      outDir: result.outDir,
      frames: result.frames,
      assetMisses: result.assetMisses,
      unsettled: result.unsettled,
    },
  };
}

async function runStepsVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      "max-steps": { type: "string" },
      root: { type: "string" },
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: true,
    strict: true,
  });
  const casePath = positionals[0];
  if (!casePath) throw new Error("steps requires a <case> bundle or recording path");
  const maxSteps =
    values["max-steps"] !== undefined
      ? parsePositiveInt(values["max-steps"], "max-steps", 1, 100)
      : undefined;
  const result = await runSteps({
    casePath,
    ...(values.out !== undefined ? { outDir: values.out } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(values.root !== undefined ? { root: values.root } : {}),
  });
  return {
    exitCode: result.exitCode,
    lines: result.lines,
    json: {
      exitCode: result.exitCode,
      outDir: result.outDir,
      stepsJson: result.stepsJson,
      stepsMd: result.stepsMd,
      steps: result.steps,
      totalMarkers: result.totalMarkers,
      recordingSha256: result.recordingSha256,
      assetMisses: result.assetMisses,
      unsettled: result.unsettled,
      plan: result.plan,
    },
  };
}

async function resolveOptionalVideoPath(resolved: string): Promise<string | null> {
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
  return null;
}

async function openVideoWithSystemPlayer(videoPath: string): Promise<VerbResult> {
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

async function runOpenVerb(args: string[]): Promise<VerbResult> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      headless: { type: "boolean" },
      root: { type: "string" },
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: true,
    strict: true,
  });
  const target = positionals[0];
  if (!target) throw new Error("open requires a <case> bundle or recording path");
  const resolved = path.resolve(target);
  const stat = await fs.stat(resolved);
  if (stat.isFile() && resolved.toLowerCase().endsWith(".mp4")) {
    return openVideoWithSystemPlayer(resolved);
  }
  if (stat.isDirectory()) {
    const hasMeta = await exists(path.join(resolved, "meta.json"));
    if (!hasMeta) {
      const videoPath = await resolveOptionalVideoPath(resolved);
      if (videoPath) {
        return openVideoWithSystemPlayer(videoPath);
      }
      throw new Error(`No case bundle (meta.json) or review.mp4 found at ${resolved}`);
    }
  }
  const result = await runOpenCase({
    casePath: resolved,
    headless: values.headless === true,
    ...(values.root !== undefined ? { root: values.root } : {}),
  });
  return {
    exitCode: result.exitCode,
    lines: result.lines,
    json: {
      exitCode: result.exitCode,
      file: result.file,
      opened: result.opened,
    },
  };
}

async function runPublishVerb(args: string[]): Promise<VerbResult> {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "string" },
      pr: { type: "string" },
      "allow-incomplete": { type: "boolean" },
      "max-upload-bytes": { type: "string" },
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: false,
    strict: true,
  });
  const runDir = path.resolve(requiredOption(values.run, "run"));
  const prUrl = requiredOption(values.pr, "pr");
  const maxUploadBytes =
    values["max-upload-bytes"] !== undefined
      ? parsePositiveInt(values["max-upload-bytes"], "max-upload-bytes", 100_000, 10_000_000)
      : undefined;

  return withCap(VERB_CAPS_MS.publish, async () => {
    const receipt = await publish(runDir, prUrl, {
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
      ...GLOBAL_OPTIONS,
    },
    allowPositionals: true,
    strict: true,
  });
  const bundles = values.bundles === true;

  return withCap(VERB_CAPS_MS.clean, async () => {
    const removed: string[] = [];
    const explicitRun = values.run ?? positionals[0];
    let scanRoot: string | undefined;
    if (explicitRun && !values.root) {
      const target = path.resolve(explicitRun);
      if (await isRunDir(target)) {
        removed.push(...(await cleanSingleRun(target, bundles)));
      } else {
        scanRoot = target;
      }
    } else {
      scanRoot = values.root ?? process.cwd();
    }

    if (scanRoot !== undefined) {
      const artifactsRoot = await resolveArtifactsRoot(scanRoot);
      const entries = await fs.readdir(artifactsRoot, { withFileTypes: true }).catch(
        (error: unknown): Dirent[] => {
          if (isErrnoCode(error, "ENOENT")) return [];
          throw error;
        },
      );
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

async function runSchemaVerb(args: string[]): Promise<VerbResult> {
  const { positionals } = parseArgs({
    args,
    options: { ...GLOBAL_OPTIONS },
    allowPositionals: true,
    strict: true,
  });
  const rawName = positionals[0];
  const available = schemaNames().join(", ");
  if (!rawName) {
    throw new Error(`schema requires a <name> (available: ${available})`);
  }
  const name = resolveSchemaName(rawName);
  if (!name) {
    throw new Error(`Unknown schema "${rawName}" (available: ${available})`);
  }
  return withCap(VERB_CAPS_MS.schema, async () => {
    const schema = jsonSchemaFor(name);
    return {
      exitCode: 0,
      lines: [JSON.stringify(schema, null, 2), `RESULT schema ${name}`],
      json: {
        exitCode: 0,
        name,
        schema,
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
    summary: "Record a manual Chromium session until closed or SIGINT",
    usage: "record --url URL [--out DIR] [--root DIR] [--headless]",
    run: runRecordVerb,
  },
  init: {
    summary: "Draft ui-verify.json in a project",
    usage: "init [dir] [--serve CMD] [--root DIR]",
    run: runInit,
  },
  doctor: {
    summary: "Check runtime and tool prerequisites",
    usage: "doctor [--for check|video|publish|walkthrough] [--root DIR]",
    run: runDoctor,
  },
  video: {
    summary: "Render review.mp4, review.json, and render.json from a run",
    usage: `video <run> [--timing skip-idle|real] [--fps ${MIN_FPS}-${MAX_FPS}] [--max-bytes N] [--keep-debug]`,
    run: runVideoVerb,
  },
  frames: {
    summary: "Render exact-offset PNG frames from a case bundle",
    usage: "frames <case> --at t1,t2,... [--dpr N] [--doc N] [--out DIR]",
    run: runFramesVerb,
  },
  steps: {
    summary: "Write steps.json, steps.md, and step PNGs from a case bundle",
    usage: "steps <case> [--out DIR] [--max-steps N]",
    run: runStepsVerb,
  },
  open: {
    summary: "Open case replay viewer in Chromium (for humans)",
    usage: "open <case>",
    run: runOpenVerb,
  },
  publish: {
    summary: "Publish review.mp4 to a GitHub PR",
    usage: "publish --run DIR --pr FULL_URL [--allow-incomplete] [--max-upload-bytes N]",
    run: runPublishVerb,
  },
  clean: {
    summary: "Delete rendered media or bundles",
    usage: "clean [target] [--bundles] [--root DIR] [--run DIR]",
    run: runCleanVerb,
  },
  schema: {
    summary: "Print JSON Schema for a named contract schema",
    usage: "schema <name>",
    run: runSchemaVerb,
  },
} as const satisfies Record<string, VerbSpec>;

function isVerbName(value: string): value is keyof typeof VERBS {
  return Object.hasOwn(VERBS, value);
}

function helpText(): string {
  return [
    "ui-verify 0.1.0",
    "",
    "Usage: ui-verify <verb> [options]",
    "",
    "Verbs:",
    ...Object.values(VERBS).map((v) => `  ${v.usage}\n      ${v.summary}`),
    "",
    "Global options: --json (print one JSON object), -h/--help",
  ].join("\n");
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
    console.log(helpText());
    return;
  }

  const rest = rawArgs.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    if (isVerbName(first)) {
      console.log(`ui-verify ${first}: ${VERBS[first].summary}\n\nUsage: ui-verify ${VERBS[first].usage}`);
      return;
    }
    console.log(helpText());
    return;
  }

  const wantsJson = rawArgs.includes("--json");
  try {
    if (!isVerbName(first)) {
      throw new Error(`Unknown verb: ${first}. Run "ui-verify --help" for usage.`);
    }
    const result = await VERBS[first].run(rest);
    if (isShuttingDown()) {
      process.exitCode = 2;
      return;
    }
    if (wantsJson) {
      console.log(JSON.stringify(result.json, null, 2));
    } else {
      console.log(result.lines.join("\n"));
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    if (isShuttingDown()) {
      process.exitCode = 2;
      return;
    }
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

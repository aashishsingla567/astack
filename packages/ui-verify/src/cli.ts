#!/usr/bin/env bun
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readJSON, writeJSON, freeze, command, loadProfile, expand, inside } from "./core.ts";
import { run } from "./run.ts";
import { packageVideo } from "./media.ts";
import { cleanCompact } from "./cleanup.ts";
import { publish } from "./publish.ts";
import { array, errorMessage, isRecord, object, optional, parse, string } from "./schema.ts";
import { recordedTraceSchema } from "./types.ts";

const [, , operation, ...args] = process.argv;
const flags: Record<string, string | true> = {};
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (!arg) continue;
  if (!arg.startsWith("--")) throw new Error(`Unexpected positional argument ${arg}`);
  const key = arg.slice(2);
  if (Object.hasOwn(flags, key)) throw new Error(`Duplicate option --${key}`);
  const next = args[i + 1];
  if (next !== undefined && !next.startsWith("--")) {
    flags[key] = next;
    i++;
  } else {
    flags[key] = true;
  }
}

const needed = (name: string): string => {
  const value = flags[name];
  if (typeof value !== "string") throw new Error(`--${name} is required`);
  return value;
};

const optionalFlag = (name: string): string | undefined => {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`--${name} requires a value`);
  return value;
};

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const kitRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const pkgVersionSchema = object({ version: string });

function assertPlaywrightVersion(version: string): void {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const major = match ? Number(match[1]) : NaN;
  const minor = match ? Number(match[2]) : NaN;
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 1 || (major === 1 && minor < 63)) {
    throw new Error(
      `@playwright/test ${version} is unsupported; requires @playwright/test >= 1.63.0`,
    );
  }
}

async function pathExists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    (error: unknown) => {
      if (isRecord(error) && error.code === "ENOENT") return false;
      throw error;
    },
  );
}
const openResultSchema = object({
  runDir: string,
  retention: optional(string),
  cases: optional(
    array(
      object({
        id: string,
        trace: optional(string),
        traces: optional(array(recordedTraceSchema)),
      }),
    ),
  ),
});
const openContractSchema = object({
  profileFile: string,
});

async function probeBinary(binary: string, probeArgs: string[]) {
  const res = await command([binary, ...probeArgs], { allowFailure: true }).catch(() => null);
  if (!res || res.code !== 0) return { available: false as const, version: null };
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
  return { available: true as const, version: firstLine };
}

async function runSelfDoctor() {
  const bunStatus = process.versions.bun
    ? { available: true as const, version: process.versions.bun }
    : await probeBinary("bun", ["--version"]);
  const nodeStatus = await probeBinary("node", ["--version"]);
  if (!bunStatus.available && !nodeStatus.available) {
    throw new Error("Neither Bun nor Node runtime is available");
  }
  print({
    status: "ok",
    runtime: {
      active: process.versions.bun ? "bun" : "node",
      bun: bunStatus,
      node: nodeStatus,
    },
    tools: {
      ffmpeg: await probeBinary("ffmpeg", ["-version"]),
      ffprobe: await probeBinary("ffprobe", ["-version"]),
      gh: await probeBinary("gh", ["--version"]),
    },
  });
}

async function main() {
  if (!operation || ["help", "--help"].includes(operation)) {
    console.log(
      `ui-verify 0.1.0\n\ninit --root PATH [--out FILE]\ndoctor --self | --profile FILE\nfreeze --profile FILE --manifest FILE [--out FILE]\nrun --contract FILE\npackage --run DIR [--max-bytes 8000000] [--keep-debug]\nopen --run DIR [--port 9323]\nclean --profile FILE [--keep 1]\npublish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]\n\nRuns require an approved fixture-only profile. Publishing is always explicit.\nSee ${kitRoot}/README.md`,
    );
    return;
  }
  if (operation === "init") {
    const root = path.resolve(needed("root"));
    const out = path.resolve(
      optionalFlag("out") ?? path.join(root, "ui-verify.project.json"),
    );
    try {
      await fs.access(out);
      throw new Error("Refusing to overwrite an existing profile");
    } catch (e) {
      if (!isRecord(e) || e.code !== "ENOENT") throw e;
    }
    const names = await fs.readdir(root);
    const config =
      names.find((n) => /^playwright\.config\.[cm]?[jt]s$/.test(n)) ?? "playwright.config.ts";
    await writeJSON(out, {
      version: 1,
      approved: false,
      root: path.relative(path.dirname(out), root) || ".",
      stateMode: "fixture",
      captureMode: "scoped",
      debugArtifacts: false,
      playwrightConfig: config,
      projects: [],
      runCommand: [],
      server: { command: [], readyPath: "/", timeoutMs: 60000 },
      viewport: { width: 1280, height: 800 },
      timeoutMs: 180000,
      caseTimeoutMs: 45000,
      artifacts: ".ui-verify/runs",
    });
    print({
      profile: out,
      status: "draft",
      next: "Review repo instructions, fill safe project/runner/server fields, and set approved:true",
    });
    return;
  }
  if (operation === "doctor") {
    if (flags.self && flags.profile) {
      throw new Error("Pass either --self or --profile FILE, not both");
    }
    if (flags.self === true) {
      await runSelfDoctor();
      return;
    }
    if (!flags.profile) {
      throw new Error("Pass --self or --profile FILE");
    }
    const { profile, root } = await loadProfile(needed("profile"));
    const req = createRequire(path.join(root, "package.json"));
    const playwright = parse(
      pkgVersionSchema,
      req("@playwright/test/package.json"),
      "@playwright/test/package.json",
    );
    assertPlaywrightVersion(playwright.version);
    for (const binary of ["ffmpeg", "ffprobe"]) await command([binary, "-version"]);
    print({
      node: process.version,
      playwright: playwright.version,
      projectRoot: root,
      project: profile.projects[0],
      runCommand: profile.runCommand,
      tools: "ffmpeg and ffprobe available",
      publication: "gh authentication/attachment permission checked only on publish",
    });
    return;
  }
  if (operation === "clean") {
    const { profile, root } = await loadProfile(needed("profile"));
    print(
      await cleanCompact(path.resolve(root, profile.artifacts ?? ".ui-verify/runs"), {
        keep: Number(optionalFlag("keep") ?? 1),
      }),
    );
    return;
  }
  if (operation === "freeze") {
    print(
      await freeze(
        needed("profile"),
        needed("manifest"),
        path.resolve(optionalFlag("out") ?? ".ui-verify/contract.json"),
      ),
    );
    return;
  }
  if (operation === "run") {
    const result = await run(needed("contract"));
    print({
      runDir: result.runDir,
      execution: result.executionStatus,
      evidence: result.evidenceStatus,
      counts: result.counts,
      cleanup: result.processState.cleanup,
    });
    process.exitCode = result.executionStatus === "passed" ? 0 : 1;
    return;
  }
  if (operation === "package") {
    print(
      await packageVideo(needed("run"), Number(optionalFlag("max-bytes") ?? 8000000), {
        keepDebug: flags["keep-debug"] === true,
      }),
    );
    return;
  }
  if (operation === "publish") {
    print(
      await publish(needed("run"), needed("pr"), {
        allowCandidate: flags["allow-candidate"] === true,
        allowIncomplete: flags["allow-incomplete"] === true,
      }),
    );
    return;
  }
  if (operation === "open") {
    const result = parse(
      openResultSchema,
      await readJSON(path.join(path.resolve(needed("run")), "result.json")),
      "result.json",
    );
    const traceCommands = (result.cases ?? []).flatMap((c) => {
      const relPaths = c.traces?.map((t) => t.path) ?? (c.trace ? [c.trace] : []);
      return relPaths.map(
        (rel) => `npx playwright show-trace ${JSON.stringify(inside(result.runDir, rel))}`,
      );
    });
    const video = path.join(result.runDir, "review.mp4");
    const hasVideo = await pathExists(video);
    const htmlReport = path.join(result.runDir, "html");
    const hasHtml = await pathExists(htmlReport);
    if (result.retention === "compact" || (!hasHtml && hasVideo)) {
      const opener =
        process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
      if (opener) await command([opener, video]);
      print({
        video,
        ...(traceCommands.length ? { traces: traceCommands } : {}),
        ...(opener ? {} : { next: "Open this MP4 with your local player" }),
      });
      return;
    }
    const contract = parse(
      openContractSchema,
      await readJSON(path.join(result.runDir, "contract.json")),
      "contract.json",
    );
    const profile = await loadProfile(contract.profileFile);
    if (!profile.profile.showReportCommand) {
      throw new Error(
        "Configure showReportCommand using the project-approved task runner and {REPORT}/{PORT} placeholders",
      );
    }
    if (traceCommands.length) print({ traces: traceCommands });
    const { spawn } = await import("node:child_process");
    const argv = expand(profile.profile.showReportCommand, {
      REPORT: htmlReport,
      PORT: optionalFlag("port") ?? "9323",
    });
    const executable = argv[0];
    if (!executable) throw new Error("showReportCommand must not be empty");
    const child = spawn(executable, argv.slice(1), {
      cwd: profile.root,
      stdio: "inherit",
      shell: false,
    });
    const stop = () => child.kill("SIGTERM");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    return;
  }
  throw new Error(`Unknown operation: ${operation}`);
}

main().catch((error) => {
  console.error(`ui-verify: ${errorMessage(error)}`);
  process.exitCode = 2;
});

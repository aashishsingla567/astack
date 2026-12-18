#!/usr/bin/env bun
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readJSON, writeJSON, freeze, command, loadProfile, parseBaseURL } from "./core.ts";
import { run } from "./run.ts";
import { packageVideo } from "./media.ts";
import { cleanCompact } from "./cleanup.ts";
import { publish } from "./publish.ts";
import { errorMessage, isRecord, object, parse, string } from "./schema.ts";
import { buildWalkthrough } from "./walkthrough/build.ts";
import { chromiumStatus, recordWalkthrough } from "./walkthrough/record.ts";
import { verifyWalkthrough } from "./walkthrough/verify.ts";
import { loadVoiceSpec } from "./walkthrough/voice.ts";

const [, , operation, ...rawArgs] = process.argv;
// `walkthrough` takes a sub-operation (build or verify) before its flags.
const walkthroughOperation = operation === "walkthrough" ? rawArgs[0] : undefined;
const args = operation === "walkthrough" ? rawArgs.slice(1) : rawArgs;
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

const openResultSchema = object({
  runDir: string,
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
  const chromium = await chromiumStatus();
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
      chromium: chromium.installed
        ? { installed: true, executable: chromium.executable }
        : { installed: false, next: `Run bunx playwright install chromium in ${kitRoot}` },
    },
  });
}

async function main() {
  if (!operation || ["help", "--help"].includes(operation)) {
    console.log(
      `ui-verify 0.1.0\n\ninit --root PATH [--out FILE] [--url URL]\ndoctor --self | --profile FILE\nfreeze --profile FILE --manifest FILE [--out FILE]\nrun --contract FILE\npackage --run DIR [--max-bytes 8000000] [--keep-debug]\nopen --run DIR\nclean --profile FILE [--keep 1]\npublish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]\nwalkthrough record --url URL --scenario FILE --dir DIR [--headed]\n  FILE is a module whose default export is async ({ page, walk, expect }) => {...}.\nwalkthrough build --dir DIR [--voice-config FILE]\n  FILE is JSON: {\"kind\":\"silent\"}, {\"kind\":\"command\",\"argv\":[\"espeak-ng\",\"-w\",\"{out}\",\"{text}\"]} or {\"kind\":\"files\",\"dir\":\"voices\"}.\n  Without FILE, DIR/voice.json is used when present, else silent.\nwalkthrough verify --dir DIR [--level quick|full]\n\nRuns require an approved profile with exactly one of server (fixture mode, owned server) or baseURL (external mode, app not isolated). Publishing is always explicit.\nSee ${kitRoot}/README.md`,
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
    const url = optionalFlag("url");
    await writeJSON(out, {
      version: 1,
      approved: false,
      root: path.relative(path.dirname(out), root) || ".",
      captureMode: "scoped",
      debugArtifacts: false,
      playwrightConfig: config,
      projects: [],
      runCommand: [],
      ...(url === undefined
        ? { stateMode: "fixture", server: { command: [], readyPath: "/", timeoutMs: 60000 } }
        : { stateMode: "external", baseURL: parseBaseURL(url) }),
      viewport: { width: 1280, height: 800 },
      timeoutMs: 180000,
      caseTimeoutMs: 45000,
      artifacts: ".ui-verify/runs",
    });
    print({
      profile: out,
      status: "draft",
      next: "Review repo instructions, fill safe project and runner fields (and server fields in fixture mode), and set approved:true",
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
      stateMode: profile.stateMode,
      target: profile.baseURL ?? "owned fixture server",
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
  if (operation === "walkthrough") {
    if (walkthroughOperation === "record") {
      print(
        await recordWalkthrough({
          url: needed("url"),
          scenario: needed("scenario"),
          dir: needed("dir"),
          headed: flags.headed === true,
        }),
      );
      return;
    }
    const dir = path.resolve(needed("dir"));
    if (walkthroughOperation === "build") {
      print(await buildWalkthrough(dir, await loadVoiceSpec(optionalFlag("voice-config"), dir)));
      return;
    }
    if (walkthroughOperation === "verify") {
      const level = optionalFlag("level") ?? "full";
      if (level !== "quick" && level !== "full") throw new Error("--level must be quick or full");
      const results = await verifyWalkthrough(dir, level);
      print(results);
      if (results.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }
    throw new Error("Usage: walkthrough record|build|verify (see ui-verify help)");
  }
  if (operation === "open") {
    const result = parse(
      openResultSchema,
      await readJSON(path.join(path.resolve(needed("run")), "result.json")),
      "result.json",
    );
    const video = path.join(result.runDir, "review.mp4");
    await fs.access(video);
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
    if (opener) await command([opener, video]);
    print({
      video,
      ...(opener ? {} : { next: "Open this MP4 with your local player" }),
    });
    return;
  }
  throw new Error(`Unknown operation: ${operation}`);
}

main().catch((error) => {
  console.error(`ui-verify: ${errorMessage(error)}`);
  process.exitCode = 2;
});

#!/usr/bin/env bun
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readJSON, writeJSON, freeze, command, loadProfile, expand } from "./core.ts";
import { run } from "./run.ts";
import { packageVideo } from "./media.ts";
import { cleanCompact } from "./cleanup.ts";
import { publish } from "./publish.ts";
import { replayIndex, writeRecorder, importReplay } from "./replay.ts";
import assets from "./replay-assets.ts";
import { writeReplayPlayer } from "./replay-player.ts";
import { writeReplaySteps } from "./replay-steps.ts";
import { launchChromium, renderVideo } from "./render-video.ts";
import { array, errorMessage, isRecord, object, optional, parse, string } from "./schema.ts";
import { identitySchema, replaySummarySchema } from "./types.ts";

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
const replaysResultSchema = object({
  id: string,
  identity: identitySchema,
  executionStatus: string,
  cases: array(
    object({
      id: string,
      requirement: optional(string),
      expected: optional(string),
      outcome: string,
      replay: optional(replaySummarySchema),
    }),
  ),
});
const openResultSchema = object({
  runDir: string,
  retention: optional(string),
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
  const req = createRequire(import.meta.url);
  const playerDist = path.dirname(req.resolve("rrweb-player"));
  const playerPkg = parse(
    pkgVersionSchema,
    req("rrweb-player/package.json"),
    "rrweb-player/package.json",
  );
  const requiredAssets = [
    path.join(assets.dist, "rrweb.umd.min.cjs"),
    path.join(assets.dist, "style.min.css"),
    assets.notices,
    assets.css,
    path.join(playerDist, "rrweb-player.umd.min.cjs"),
    path.join(playerDist, "style.min.css"),
  ];
  for (const assetPath of requiredAssets) {
    await fs.access(assetPath);
  }
  print({
    status: "ok",
    runtime: {
      active: process.versions.bun ? "bun" : "node",
      bun: bunStatus,
      node: nodeStatus,
    },
    assets: {
      rrweb: { version: assets.version, dist: assets.dist, resolved: true },
      rrwebPlayer: { version: playerPkg.version, dist: playerDist, resolved: true },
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
      `ui-verify 0.1.0\n\ninit --root PATH [--out FILE]\ndoctor --self | --profile FILE\nfreeze --profile FILE --manifest FILE [--out FILE]\nrun --contract FILE\npackage --run DIR [--max-bytes 8000000] [--keep-debug]\nreplays --run DIR [--case CASE-ID]\nrecorder --out DIR [--commit SHA]\nplayer --out DIR\nimport-replay --file FILE --out DIR\nrender-video --replay FILE.json.gz|RUN_DIR --out FILE.mp4 [--case CASE-ID] [--max-bytes 8000000]\nexplain-replay --events FILE.json.gz --player FILE.html --out DIR [--max-steps 24]\nopen --run DIR [--port 9323]\nclean --profile FILE [--keep 1]\npublish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]\n\nRuns require an approved fixture-only profile. Publishing is always explicit.\nSee ${kitRoot}/README.md`,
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
      debugArtifacts: false,
      replay: { provider: "rrweb" },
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
    const truncated =
      result.truncated || result.cases.some((c) => c.replay?.status === "truncated");
    const captureError =
      result.captureError || result.cases.some((c) => c.replay?.status === "error");
    process.exitCode =
      truncated || captureError ? 2 : result.executionStatus === "passed" ? 0 : 1;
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
  if (operation === "recorder") {
    print(
      await writeRecorder(path.resolve(needed("out")), {
        testedCommit: optionalFlag("commit") ?? "unknown",
      }),
    );
    return;
  }
  if (operation === "player") {
    print(await writeReplayPlayer(path.resolve(needed("out"))));
    return;
  }
  if (operation === "import-replay") {
    print(await importReplay(path.resolve(needed("file")), path.resolve(needed("out"))));
    return;
  }
  if (operation === "explain-replay") {
    const browser = await launchChromium();
    try {
      print(
        await writeReplaySteps(
          path.resolve(needed("events")),
          path.resolve(needed("player")),
          path.resolve(needed("out")),
          { browser, maxSteps: Number(optionalFlag("max-steps") ?? 24) },
        ),
      );
    } finally {
      await browser.close();
    }
    return;
  }
  if (operation === "render-video") {
    const browser = await launchChromium();
    try {
      print(
        await renderVideo(needed("replay"), needed("out"), {
          caseId: optionalFlag("case"),
          maxBytes: Number(optionalFlag("max-bytes") ?? 8000000),
          browser,
        }),
      );
    } finally {
      await browser.close();
    }
    return;
  }
  if (operation === "replays") {
    const dir = path.resolve(needed("run"));
    const result = parse(
      replaysResultSchema,
      await readJSON(path.join(dir, "result.json")),
      "result.json",
    );
    const caseId = optionalFlag("case");
    if (caseId) {
      const item = result.cases.find((c) => c.id === caseId);
      if (!item) throw new Error("Unknown case ID");
      const relative = item.replay?.files?.timeline;
      if (!relative || !/^replays\/[A-Z][A-Z0-9_-]+\.txt$/.test(relative)) {
        throw new Error("Case has no readable replay");
      }
      console.log(await fs.readFile(path.join(dir, relative), "utf8"));
    } else {
      print(replayIndex(result));
    }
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
    if (result.retention === "compact") {
      const video = path.join(result.runDir, "review.mp4");
      const opener =
        process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
      if (opener) await command([opener, video]);
      else print({ video, next: "Open this MP4 with your local player" });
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
    const { spawn } = await import("node:child_process");
    const argv = expand(profile.profile.showReportCommand, {
      REPORT: path.join(result.runDir, "html"),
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

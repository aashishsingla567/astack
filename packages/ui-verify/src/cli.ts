#!/usr/bin/env bun
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readJSON, writeJSON, command, parseBaseURL } from "automation-core/runtime";
import { freeze, loadProfile } from "./core.ts";
import { run } from "./run.ts";
import { packageVideo } from "./media.ts";
import { annotate } from "./annotate.ts";
import { cleanCompact } from "./cleanup.ts";
import { publish } from "./publish.ts";
import { errorMessage, isRecord, object, parse, string } from "automation-core/schema";
import { parseFlags, print } from "automation-core/cli";
import { probeBinary } from "automation-core/doctor";
import { mediaDoctor } from "video-core/doctor";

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

async function main() {
  const [, , operation, ...args] = process.argv;
  const { flags, needed, optionalFlag } = parseFlags(args);
  if (!operation || ["help", "--help"].includes(operation)) {
    console.log(
      `ui-verify 0.1.0\n\ninit --root PATH [--out FILE] [--url URL]\ndoctor --self | --profile FILE\nfreeze --profile FILE --manifest FILE [--out FILE]\nrun --contract FILE\npackage --run DIR [--max-bytes 8000000] [--keep-debug]\nannotate --run DIR [--before DIR] --dir SCRIPT_DIR [--voice-config FILE]\nopen --run DIR\nclean --profile FILE [--keep 1]\npublish --run DIR --pr FULL_URL [--allow-candidate] [--allow-incomplete]\n\nRuns require an approved profile with exactly one of server (fixture mode, owned server) or baseURL (external mode, app not isolated). Publishing is always explicit.\nSee ${kitRoot}/README.md`,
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
      const report = await mediaDoctor();
      print({ ...report, tools: { ...report.tools, gh: await probeBinary("gh", ["--version"]) } });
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
  if (operation === "annotate") {
    print(await annotate({
      run: needed("run"),
      before: optionalFlag("before"),
      dir: needed("dir"),
      voiceConfig: optionalFlag("voice-config"),
    }));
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

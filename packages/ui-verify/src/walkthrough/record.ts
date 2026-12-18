import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { command, parseBaseURL } from "../core.ts";
import { errorMessage, isRecord } from "../schema.ts";
import { loadTheme, type Canvas } from "./theme.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "../..");
const resolver = createRequire(import.meta.url);
const RUNNER_SPEC = "record-runner.spec.ts";
const RECORD_TIMEOUT_MS = 15 * 60_000;
const NODE_MIN_MAJOR = 20;
/** The message of the launch error when the browser build is not installed. */
const MISSING_EXECUTABLE = "Executable doesn't exist";

export interface RecordOptions {
  url: string;
  scenario: string;
  dir: string;
  headed: boolean;
}

export interface Recording {
  dir: string;
  video: string;
  markers: string;
}

/** The scenario failed. `failure` is the end of Playwright's output. */
export interface RecordFailure {
  dir: string;
  failure: string;
}

/** One Chromium project and one worker; only the internal runner spec is collected. */
function recordConfig(url: string, canvas: Canvas, headed: boolean, outputDir: string): string {
  const config = {
    testDir: here,
    testMatch: RUNNER_SPEC,
    outputDir,
    workers: 1,
    retries: 0,
    forbidOnly: true,
    timeout: RECORD_TIMEOUT_MS,
    reporter: [["list"]],
    use: {
      baseURL: url,
      headless: !headed,
      viewport: { width: canvas.width, height: canvas.height },
    },
    projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  };
  return `export default ${JSON.stringify(config, null, 2)};\n`;
}

/**
 * Runs a scenario against a running app with this package's own `@playwright/test`. Playwright
 * runs under Node, because its loader transforms TypeScript scenarios there.
 */
export async function recordWalkthrough(
  options: RecordOptions,
): Promise<Recording | RecordFailure> {
  if (!(await nodeReady())) {
    throw new Error(
      `walkthrough record needs Node ${NODE_MIN_MAJOR}+ on PATH (Playwright's test runner does not run under Bun)`,
    );
  }
  const url = parseBaseURL(options.url);
  const scenario = path.resolve(options.scenario);
  const dir = path.resolve(options.dir);
  await fs.access(scenario);
  await fs.mkdir(dir, { recursive: true });
  const { canvas } = await loadTheme(dir);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-record-"));
  let failure: string | undefined;
  try {
    const config = path.join(work, "record.config.mjs");
    await fs.writeFile(
      config,
      recordConfig(url, canvas, options.headed, path.join(work, "output")),
    );
    const result = await command(
      ["node", resolver.resolve("@playwright/test/cli"), "test", "-c", config],
      {
        env: { ...process.env, UI_VERIFY_SCENARIO: scenario, UI_VERIFY_WORKDIR: dir },
        allowFailure: true,
      },
    );
    if (result.code !== 0) {
      const output = `${result.stdout}${result.stderr}`.slice(-1800);
      failure = `Scenario failed (exit ${result.code ?? result.signal}): ${output}`;
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
  if (failure !== undefined) return { dir, failure };
  const recording = {
    dir,
    video: path.join(dir, "capture.webm"),
    markers: path.join(dir, "markers.json"),
  };
  await Promise.all([fs.access(recording.video), fs.access(recording.markers)]);
  return recording;
}

/** Whether `node` on PATH is at least `NODE_MIN_MAJOR`, the runtime that Playwright's runner needs. */
async function nodeReady(): Promise<boolean> {
  const probe = await command(["node", "--version"], { allowFailure: true }).catch(
    (error: unknown) => {
      if (isRecord(error) && error.code === "ENOENT") return null;
      throw error;
    },
  );
  const major = /^v(\d+)\./.exec(probe?.stdout ?? "")?.[1];
  return probe?.code === 0 && major !== undefined && Number(major) >= NODE_MIN_MAJOR;
}

/** Whether the headless Chromium that `walkthrough record` launches is installed. */
async function chromiumInstalled(): Promise<boolean> {
  const browser = await chromium.launch().then(
    (launched) => launched,
    (error: unknown) => {
      if (errorMessage(error).includes(MISSING_EXECUTABLE)) return null;
      throw error;
    },
  );
  if (browser === null) return false;
  await browser.close();
  return true;
}

/** What `walkthrough record` needs that this host lacks. `ready` is true when `missing` is empty. */
export async function recordReadiness(): Promise<{ ready: boolean; missing: string[] }> {
  const missing: string[] = [];
  if (!(await nodeReady())) missing.push(`Node ${NODE_MIN_MAJOR}+ on PATH`);
  if (!(await chromiumInstalled())) {
    missing.push(`Chromium: run bunx playwright install chromium in ${packageRoot}`);
  }
  return { ready: missing.length === 0, missing };
}

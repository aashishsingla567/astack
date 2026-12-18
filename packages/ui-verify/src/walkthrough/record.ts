import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { command, parseBaseURL } from "../core.ts";
import { isRecord } from "../schema.ts";
import { loadTheme, type Canvas } from "./theme.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const resolver = createRequire(import.meta.url);
const RUNNER_SPEC = "record-runner.spec.ts";
const RECORD_TIMEOUT_MS = 15 * 60_000;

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
 * runs under Node, because its loader transforms TypeScript scenarios there; Bun loads them as is.
 */
export async function recordWalkthrough(options: RecordOptions): Promise<Recording> {
  const url = parseBaseURL(options.url);
  const scenario = path.resolve(options.scenario);
  const dir = path.resolve(options.dir);
  await fs.access(scenario);
  await fs.mkdir(dir, { recursive: true });
  const { canvas } = await loadTheme(dir);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-record-"));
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
      throw new Error(`walkthrough record failed (exit ${result.code ?? result.signal}): ${output}`);
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
  const recording = {
    dir,
    video: path.join(dir, "capture.webm"),
    markers: path.join(dir, "markers.json"),
  };
  await Promise.all([fs.access(recording.video), fs.access(recording.markers)]);
  return recording;
}

type ExecutableSource = { executablePath(): string };
const isExecutableSource = (value: unknown): value is ExecutableSource =>
  isRecord(value) && typeof value.executablePath === "function";

/** Whether the Chromium that this package's Playwright launches is installed. */
export async function chromiumStatus(): Promise<{ installed: boolean; executable: string }> {
  const playwrightPackage = createRequire(resolver.resolve("@playwright/test/package.json"));
  const playwrightDir = path.dirname(playwrightPackage.resolve("playwright/package.json"));
  const loaded: unknown = await import(pathToFileURL(path.join(playwrightDir, "index.mjs")).href);
  const chromium = isRecord(loaded) ? loaded.chromium : undefined;
  if (!isExecutableSource(chromium)) throw new Error("playwright does not export chromium");
  const executable = chromium.executablePath();
  const installed = await fs.access(executable).then(
    () => true,
    (error: unknown) => {
      if (isRecord(error) && error.code === "ENOENT") return false;
      throw error;
    },
  );
  return { installed, executable };
}

import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserType } from "@playwright/test";
import { writeJSON } from "./fsutil.ts";
import { command, freePort, hash, isErrnoCode, readJSON, spawnOwned } from "./proc.ts";
import {
  packageVersionSchema,
  parse,
  projectConfigSchema,
  type Identity,
  type ProjectConfig,
} from "./schemas.ts";
import { errorMessage } from "./util.ts";

export type { ProjectConfig };

export const PROJECT_CONFIG_FILE = "ui-verify.json";

const PLAYWRIGHT_CONFIG_NAMES = [
  "playwright.config.ts",
  "playwright.config.mts",
  "playwright.config.cts",
  "playwright.config.js",
  "playwright.config.mjs",
  "playwright.config.cjs",
] as const;

export interface RrwebAssets {
  dist: string;
  version: string;
  notices: string;
  scriptPath: string;
  stylePath: string;
}

let cachedRrwebAssets: RrwebAssets | undefined;

/** Resolves the pinned rrweb dist paths and third-party notices bundled with ui-verify. */
export function rrwebAssets(): RrwebAssets {
  if (cachedRrwebAssets) return cachedRrwebAssets;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dist = path.dirname(createRequire(import.meta.url).resolve("rrweb"));
  const rawPkg: unknown = JSON.parse(
    fsSync.readFileSync(path.join(dist, "../package.json"), "utf8"),
  );
  const pkg = parse(packageVersionSchema, rawPkg, "rrweb/package.json");
  cachedRrwebAssets = {
    dist,
    version: pkg.version,
    notices: path.join(here, "replay-notices.txt"),
    scriptPath: path.join(dist, "rrweb.umd.min.cjs"),
    stylePath: path.join(dist, "style.min.css"),
  };
  return cachedRrwebAssets;
}

export function inside(root: string, relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath) {
    throw new Error("Expected a relative project path");
  }
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path leaves project: ${relativePath}`);
  }
  return target;
}

interface PlaywrightModuleLike {
  chromium: Pick<BrowserType, "launch" | "executablePath">;
}

function isPlaywrightModule(value: unknown): value is PlaywrightModuleLike {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return false;
  }
  if (!("chromium" in value)) return false;
  const chromium = value.chromium;
  return (
    typeof chromium === "object" &&
    chromium !== null &&
    "launch" in chromium &&
    typeof chromium.launch === "function" &&
    "executablePath" in chromium &&
    typeof chromium.executablePath === "function"
  );
}

export interface ResolvedPlaywright {
  root: string;
  version: string;
  cliPath: string;
  chromium: Pick<BrowserType, "launch" | "executablePath">;
}

/** Resolves the target project's own `@playwright/test` package and CLI entrypoint. */
export function resolvePlaywright(root = process.cwd()): ResolvedPlaywright {
  const resolvedRoot = path.resolve(root);
  const requireFromProject = createRequire(path.join(resolvedRoot, "package.json"));
  let cliPath: string;
  let mod: unknown;
  let pkgRaw: unknown;
  try {
    cliPath = requireFromProject.resolve("@playwright/test/cli");
    mod = requireFromProject("@playwright/test");
    pkgRaw = requireFromProject("@playwright/test/package.json");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not resolve @playwright/test from ${resolvedRoot}: ${detail}`,
    );
  }
  if (!isPlaywrightModule(mod)) {
    throw new Error("Invalid @playwright/test module: missing chromium.launch");
  }
  const pkg = parse(packageVersionSchema, pkgRaw, "@playwright/test/package.json");
  return {
    root: resolvedRoot,
    version: pkg.version,
    cliPath,
    chromium: mod.chromium,
  };
}

export interface LaunchChromiumOptions {
  headless?: boolean;
  handleSIGINT?: boolean;
  handleSIGTERM?: boolean;
  handleSIGHUP?: boolean;
}

/** Launches Chromium from the project's own `@playwright/test` dependency. */
export async function launchChromium(
  root = process.cwd(),
  options: LaunchChromiumOptions = {},
): Promise<Browser> {
  const pw = resolvePlaywright(root);
  return pw.chromium.launch({
    headless: options.headless ?? true,
    handleSIGINT: options.handleSIGINT ?? false,
    handleSIGTERM: options.handleSIGTERM ?? false,
    handleSIGHUP: options.handleSIGHUP ?? false,
  });
}

/** Runs `fn` with a supplied or newly launched Chromium browser, closing owned instances in `finally`. */
export async function withBrowser<T>(
  options: {
    root?: string;
    browser?: Browser;
    launch?: LaunchChromiumOptions;
  },
  fn: (browser: Browser) => Promise<T>,
): Promise<T> {
  const ownBrowser = options.browser === undefined;
  const browser = options.browser ?? (await launchChromium(options.root, options.launch));
  let completed = false;
  try {
    const result = await fn(browser);
    completed = true;
    return result;
  } finally {
    if (ownBrowser && browser.isConnected()) {
      await browser.close().catch((closeErr: unknown) => {
        if (completed) throw closeErr;
        process.stderr.write(`Chromium close warning: ${errorMessage(closeErr)}\n`);
      });
    }
  }
}

export function parseProjectConfig(raw: unknown, root: string): ProjectConfig {
  const parsed = parse(projectConfigSchema, raw, PROJECT_CONFIG_FILE);
  inside(root, parsed.testsDir);
  if (parsed.playwrightConfig !== undefined) {
    inside(root, parsed.playwrightConfig);
  }
  inside(root, parsed.artifactsDir);

  const { identityHeader: rawHeader, ...rest } = parsed;
  const trimmedHeader = rawHeader?.trim();
  return {
    ...rest,
    ...(trimmedHeader ? { identityHeader: trimmedHeader } : {}),
  };
}

export async function findPlaywrightConfig(root: string): Promise<string | undefined> {
  const entries = await fs.readdir(root).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) {
      const empty: string[] = [];
      return empty;
    }
    throw error;
  });
  const entrySet = new Set(entries);
  return PLAYWRIGHT_CONFIG_NAMES.find((name) => entrySet.has(name));
}

/** Loads and validates `ui-verify.json` from a project directory or explicit file path. */
export async function loadProjectConfig(
  rootOrConfigPath = process.cwd(),
): Promise<{ root: string; configPath: string; config: ProjectConfig }> {
  const resolvedInput = path.resolve(rootOrConfigPath);
  const stat = await fs.stat(resolvedInput).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) return null;
    throw error;
  });
  const configPath =
    stat?.isFile() || resolvedInput.endsWith(".json")
      ? resolvedInput
      : path.join(resolvedInput, PROJECT_CONFIG_FILE);

  let raw: unknown;
  try {
    raw = await readJSON(configPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      throw new Error(
        `Missing ${PROJECT_CONFIG_FILE} at ${configPath}; run "ui-verify init" to create one`,
      );
    }
    throw error;
  }
  const root = await fs.realpath(path.dirname(configPath));
  const config = parseProjectConfig(raw, root);
  return { root, configPath, config };
}

/** Drafts a starter `ui-verify.json` in `root`, refusing to overwrite an existing file. */
export async function initProjectConfig(
  rootDir = process.cwd(),
  options: { serve?: string } = {},
): Promise<{ configPath: string; config: ProjectConfig }> {
  const root = await fs.realpath(path.resolve(rootDir));
  const configPath = path.join(root, PROJECT_CONFIG_FILE);
  let exists = false;
  try {
    await fs.access(configPath);
    exists = true;
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
  if (exists) {
    throw new Error(`Refusing to overwrite existing ${configPath}`);
  }

  const entries = await fs.readdir(root, { withFileTypes: true });
  const dirNames = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  const testsDir = ["tests", "e2e", "test"].find((candidate) => dirNames.has(candidate)) ?? "tests";
  const playwrightConfig = await findPlaywrightConfig(root);

  const draft = {
    ...(options.serve !== undefined ? { serve: options.serve } : {}),
    readyUrl: "/",
    testsDir,
    ...(playwrightConfig !== undefined ? { playwrightConfig } : {}),
  };
  const config = parseProjectConfig(draft, root);
  await writeJSON(configPath, draft);
  return { configPath, config };
}

export function resolveReadyUrl(
  readyUrl: string,
  port: number,
): { baseURL: string; readyURL: string } {
  const origin = `http://127.0.0.1:${port}`;
  if (readyUrl.startsWith("/")) {
    return {
      baseURL: origin,
      readyURL: new URL(readyUrl, origin).href,
    };
  }
  const expanded = readyUrl.replaceAll("{PORT}", String(port));
  const parsed = new URL(expanded);
  return {
    baseURL: parsed.origin,
    readyURL: parsed.href,
  };
}

export function expandCommand(
  cmd: string | readonly string[],
  replacements: Record<string, string | number>,
): string | string[] {
  const substitute = (part: string) =>
    part.replace(/\{([A-Z_]+)\}/g, (_, key: string) => {
      if (!Object.hasOwn(replacements, key)) {
        throw new Error(`Unknown command placeholder: ${key}`);
      }
      return String(replacements[key]);
    });
  return typeof cmd === "string" ? substitute(cmd) : cmd.map(substitute);
}

/** Captures repository HEAD, dirty state, and a deterministic diff hash for run provenance. */
export async function gitIdentity(root: string): Promise<Identity> {
  const head = await command(["git", "rev-parse", "HEAD"], { cwd: root, allowFailure: true });
  if (head.code !== 0) {
    return { head: null, dirty: true, diffHash: null, note: "Project is outside Git" };
  }
  const diff = await command(["git", "diff", "HEAD", "--binary"], { cwd: root });
  const base = (
    await command(["git", "rev-parse", "--show-toplevel"], { cwd: root })
  ).stdout.trim();
  const untracked = await command(["git", "ls-files", "-z", "--others", "--exclude-standard"], {
    cwd: base,
  });
  const files: Record<string, string> = {};
  for (const name of untracked.stdout.split("\0").filter(Boolean)) {
    if (
      name.split("/").includes(".ui-verify") ||
      /\.ui-verify-.*\.config\.[cm]?[jt]s$/.test(name)
    ) {
      continue;
    }
    if (/(^|[/\\])(?:\.env[^/\\]*|\.auth)(?:[/\\]|$)/.test(name)) {
      files[name] = "sensitive-untracked; contents excluded";
      continue;
    }
    const p = inside(base, name);
    const stat = await fs.lstat(p);
    files[name] = stat.isSymbolicLink()
      ? hash(await fs.readlink(p))
      : stat.isFile()
        ? hash(await fs.readFile(p))
        : "non-regular-untracked";
  }
  return {
    head: head.stdout.trim(),
    dirty: Boolean(diff.stdout) || Boolean(Object.keys(files).length),
    diffHash: hash(JSON.stringify({ diff: diff.stdout, files })),
  };
}

export interface AppTarget {
  root: string;
  serve?: string | string[];
  readyUrl: string;
  identityHeader?: string;
  serverTimeoutMs: number;
  runId: string;
  explicitUrl?: string;
  signal?: AbortSignal;
}

export function appTargetForConfig(options: {
  root: string;
  config: ProjectConfig;
  runId: string;
  explicitUrl?: string;
  signal?: AbortSignal;
}): AppTarget {
  return {
    root: options.root,
    serve: options.config.serve,
    readyUrl: options.config.readyUrl,
    identityHeader: options.config.identityHeader,
    serverTimeoutMs: options.config.serverTimeoutMs,
    runId: options.runId,
    ...(options.explicitUrl !== undefined ? { explicitUrl: options.explicitUrl } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

export async function resolveTargetConfig(options: {
  root?: string;
  configPath?: string;
  explicitUrl?: string;
}): Promise<{ root: string; config: ProjectConfig }> {
  if (options.configPath) {
    const loaded = await loadProjectConfig(options.configPath);
    return { root: loaded.root, config: loaded.config };
  }
  const dir = path.resolve(options.root ?? process.cwd());
  try {
    const loaded = await loadProjectConfig(dir);
    return { root: loaded.root, config: loaded.config };
  } catch (error) {
    if (options.explicitUrl && errorMessage(error).includes("Missing ui-verify.json")) {
      const realRoot = await fs.realpath(dir);
      return {
        root: realRoot,
        config: parseProjectConfig({}, realRoot),
      };
    }
    throw error;
  }
}

/** Starts an owned server on an ephemeral port, waits for readiness + identity header, runs `work`, and always stops it. */
export async function withApp<T>(
  target: AppTarget,
  work: (baseURL: string, serverPid?: number) => Promise<T>,
): Promise<T> {
  if (target.explicitUrl) {
    return work(target.explicitUrl.replace(/\/$/, ""), undefined);
  }
  if (!target.serve) {
    throw new Error("Configure serve in ui-verify.json or pass --url URL");
  }
  const port = await freePort();
  const { baseURL, readyURL } = resolveReadyUrl(target.readyUrl, port);
  const expanded = expandCommand(target.serve, { PORT: port });
  const server = spawnOwned({
    command: expanded,
    cwd: target.root,
    env: {
      ...process.env,
      PORT: String(port),
      UI_VERIFY_RUN_ID: target.runId,
    },
    stdio: "pipe",
  });

  try {
    const deadline = Date.now() + target.serverTimeoutMs;
    let ready = false;
    let lastProbeError = "";
    while (Date.now() < deadline) {
      if (target.signal?.aborted) {
        throw new Error("Aborted before server readiness");
      }
      if (server.launchError) {
        throw server.launchError;
      }
      if (server.exitCode !== null || server.signalCode !== null) {
        const tail = server.tail();
        throw new Error(
          `Owned server exited (${server.exitCode ?? server.signalCode}) before readiness${tail ? `:\n${tail}` : ""}`,
        );
      }
      let response: Response | undefined;
      try {
        response = await fetch(readyURL, {
          signal: AbortSignal.timeout(1500),
          redirect: "error",
        });
      } catch (error) {
        lastProbeError = errorMessage(error);
      }
      if (response) {
        if (response.ok) {
          if (
            target.identityHeader &&
            response.headers.get(target.identityHeader) !== target.runId
          ) {
            throw new Error(`Server run identity mismatch on header ${target.identityHeader}`);
          }
          ready = true;
          break;
        }
        lastProbeError = `HTTP ${response.status}`;
      }
      await sleep(150);
    }
    if (!ready) {
      const tail = server.tail();
      const reason = lastProbeError ? ` (${lastProbeError})` : "";
      throw new Error(
        `Server did not answer at ${readyURL} within ${Math.round(target.serverTimeoutMs / 1000)}s${reason}${tail ? `:\n${tail}` : ""}`,
      );
    }
    return await work(baseURL, server.pid);
  } finally {
    await server.stop();
  }
}

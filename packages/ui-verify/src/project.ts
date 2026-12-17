import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserType } from "@playwright/test";
import { writeJSON } from "./fsutil.ts";
import { command, hash, isErrnoCode, readJSON } from "./proc.ts";
import { isRecord, isStringArray, object, parse, string } from "./schema.ts";
import type { Identity } from "./types.ts";

export const PROJECT_CONFIG_FILE = "ui-verify.json";

export interface ProjectConfig {
  serve?: string | string[];
  readyUrl: string;
  identityHeader?: string;
  testsDir: string;
  playwrightConfig?: string;
  playwrightProject?: string;
  serverTimeoutMs: number;
  caseTimeoutMs: number;
  artifactsDir: string;
}

const ALLOWED_CONFIG_KEYS = new Set([
  "serve",
  "readyUrl",
  "identityHeader",
  "testsDir",
  "playwrightConfig",
  "playwrightProject",
  "serverTimeoutMs",
  "caseTimeoutMs",
  "artifactsDir",
]);

const PLAYWRIGHT_CONFIG_NAMES = [
  "playwright.config.ts",
  "playwright.config.mts",
  "playwright.config.cts",
  "playwright.config.js",
  "playwright.config.mjs",
  "playwright.config.cjs",
] as const;

const packageVersionSchema = object({ version: string });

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

export function parseProjectConfig(raw: unknown, root: string): ProjectConfig {
  if (!isRecord(raw)) {
    throw new Error("ui-verify.json must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown key in ui-verify.json: ${key}`);
    }
  }

  let serve: string | string[] | undefined;
  if (raw.serve !== undefined) {
    if (typeof raw.serve === "string") {
      if (!raw.serve.trim()) {
        throw new Error("ui-verify.json serve string must not be empty");
      }
      serve = raw.serve;
    } else if (isStringArray(raw.serve) && raw.serve.length > 0 && raw.serve.every((s) => s.length > 0)) {
      serve = [...raw.serve];
    } else {
      throw new Error("ui-verify.json serve must be a non-empty command string or string array");
    }
  }

  const readyUrl = raw.readyUrl === undefined ? "/" : raw.readyUrl;
  if (typeof readyUrl !== "string" || !readyUrl) {
    throw new Error("ui-verify.json readyUrl must be a non-empty string");
  }
  if (
    !readyUrl.startsWith("/") &&
    !readyUrl.startsWith("http://") &&
    !readyUrl.startsWith("https://")
  ) {
    throw new Error("ui-verify.json readyUrl must start with '/', 'http://', or 'https://'");
  }

  let identityHeader: string | undefined;
  if (raw.identityHeader !== undefined) {
    if (typeof raw.identityHeader !== "string") {
      throw new Error("ui-verify.json identityHeader must be a string");
    }
    const trimmed = raw.identityHeader.trim();
    if (trimmed.length > 0) {
      if (!/^[a-z0-9-]+$/i.test(trimmed)) {
        throw new Error("ui-verify.json identityHeader must be a valid HTTP header name");
      }
      identityHeader = trimmed;
    }
  }

  const testsDir = raw.testsDir === undefined ? "tests" : raw.testsDir;
  if (typeof testsDir !== "string" || !testsDir.trim()) {
    throw new Error("ui-verify.json testsDir must be a relative path");
  }
  inside(root, testsDir);

  let playwrightConfig: string | undefined;
  if (raw.playwrightConfig !== undefined) {
    if (typeof raw.playwrightConfig !== "string" || !raw.playwrightConfig.trim()) {
      throw new Error("ui-verify.json playwrightConfig must be a relative path");
    }
    inside(root, raw.playwrightConfig);
    playwrightConfig = raw.playwrightConfig;
  }

  let playwrightProject: string | undefined;
  if (raw.playwrightProject !== undefined) {
    if (typeof raw.playwrightProject !== "string" || !raw.playwrightProject.trim()) {
      throw new Error("ui-verify.json playwrightProject must be a non-empty string");
    }
    playwrightProject = raw.playwrightProject;
  }

  const serverTimeoutMs = raw.serverTimeoutMs === undefined ? 60_000 : raw.serverTimeoutMs;
  if (typeof serverTimeoutMs !== "number" || !Number.isInteger(serverTimeoutMs) || serverTimeoutMs < 100) {
    throw new Error("ui-verify.json serverTimeoutMs must be an integer >= 100");
  }

  const caseTimeoutMs = raw.caseTimeoutMs === undefined ? 45_000 : raw.caseTimeoutMs;
  if (typeof caseTimeoutMs !== "number" || !Number.isInteger(caseTimeoutMs) || caseTimeoutMs < 100) {
    throw new Error("ui-verify.json caseTimeoutMs must be an integer >= 100");
  }

  const artifactsDir = raw.artifactsDir === undefined ? ".ui-verify/runs" : raw.artifactsDir;
  if (typeof artifactsDir !== "string" || !artifactsDir.trim()) {
    throw new Error("ui-verify.json artifactsDir must be a relative path");
  }
  inside(root, artifactsDir);

  return {
    ...(serve !== undefined ? { serve } : {}),
    readyUrl,
    ...(identityHeader !== undefined ? { identityHeader } : {}),
    testsDir,
    ...(playwrightConfig !== undefined ? { playwrightConfig } : {}),
    ...(playwrightProject !== undefined ? { playwrightProject } : {}),
    serverTimeoutMs,
    caseTimeoutMs,
    artifactsDir,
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

import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { errorMessage, parse, parseJSONText } from "./schema.ts";
import {
  authStateSchema,
  isRecord,
  isStringArray,
  isStringRecord,
  type AuthStateBinding,
  type CaptureMode,
  type Contract,
  type EnvReceiptEntry,
  type Identity,
  type Manifest,
  type ManifestCase,
  type Profile,
  type ProfileEnv,
} from "./types.ts";

export const hash = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const readJSON = async (file: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(file, "utf8"));

export async function writeJSON(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

/** Runs every task in order even when one fails, then reports every failure under `label`. */
export async function runAll(tasks: Array<() => Promise<void>>, label: string): Promise<void> {
  const errors: unknown[] = [];
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, label);
}

export async function command(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
) {
  const executable = argv[0];
  if (!Array.isArray(argv) || !executable || argv.some((v) => typeof v !== "string")) {
    throw new Error("Commands must be nonempty string arrays");
  }
  return new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child = spawn(executable, argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const result = { code, signal, stdout, stderr };
      if (code !== 0 && !options.allowFailure) {
        reject(
          new Error(`Command ${executable} failed (${code ?? signal}): ${stderr.slice(-1800)}`),
        );
      } else {
        resolve(result);
      }
    });
  });
}

export function inside(root: string, relative: string): string {
  if (typeof relative !== "string" || !relative) {
    throw new Error("Expected a relative project path");
  }
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path leaves project: ${relative}`);
  }
  return target;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_LISTS = new Set(["server", "serverSecrets", "runner", "runnerSecrets"]);
const AUTH_STATE_PATH = /^\.ui-verify\/auth\/[^/\\]+$/;
const SECRET_KEY = /(^|_)(SECRET|PASSWORD|TOKEN|API_KEY|CREDENTIAL|PRIVATE_KEY)(_|$)/i;
const URL_CREDENTIAL = /:\/\/[^/\s:]+:[^/\s@]+@/;
const BEARER = /^Bearer\s+\S+/i;
const CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "DISPLAY",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

function isAuthStatePath(value: string): boolean {
  return (
    AUTH_STATE_PATH.test(value) &&
    value !== ".ui-verify/auth/." &&
    value !== ".ui-verify/auth/.."
  );
}

function credentialPath(name: string): boolean {
  const parts = name.split(/[/\\]/).filter((part) => part && part !== ".");
  if (parts.some((part) => part === ".auth" || part.startsWith(".env"))) return true;
  return parts.some((part, index) => part === ".ui-verify" && parts[index + 1] === "auth");
}

async function resolveRealPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (process.platform === "win32") throw error;
    // Bun's realpath treats backslash as a path separator on POSIX; fall back when target exists.
    await fs.stat(target);
    let current = path.resolve(target);
    for (let hops = 0; hops < 40; hops++) {
      const ls = await fs.lstat(current).catch(() => null);
      if (!ls) return current;
      if (ls.isSymbolicLink()) {
        current = path.resolve(path.dirname(current), await fs.readlink(current));
        continue;
      }
      return current;
    }
    throw error;
  }
}

async function credentialFiles(root: string): Promise<{ ids: Set<string>; hashes: Set<string> }> {
  const ids = new Set<string>();
  const hashes = new Set<string>();
  const seen = new Set<string>();
  const consider = async (relative: string, absolute: string) => {
    const logical = credentialPath(relative);
    let real: string;
    try {
      real = await resolveRealPath(absolute);
    } catch (error) {
      if (logical) throw error;
      return;
    }
    const realCredential = credentialPath(real);
    if (!logical && !realCredential) return;
    const st = await fs.stat(real);
    if (!st.isFile()) return;
    ids.add(`${st.dev}:${st.ino}`);
    hashes.add(hash(await fs.readFile(real)));
  };
  const walk = async (dir: string, depth: number) => {
    const st = await fs.stat(dir);
    const relative = path.relative(root, dir);
    const lastPart = relative
      .split(/[/\\]/)
      .filter((part) => part && part !== ".")
      .at(-1);
    // Revisit aliases that introduce credential paths, but stop filesystem cycles.
    const context = credentialPath(relative)
      ? "credential"
      : lastPart === ".ui-verify"
        ? "ui-verify"
        : "ordinary";
    const key = `${st.dev}:${st.ino}:${context}`;
    if (seen.has(key)) return;
    if (depth > 40) {
      throw new Error(`Credential walk exceeded 40 levels at ${path.relative(root, dir)}`);
    }
    seen.add(key);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const entryRelative = path.relative(root, absolute);
      if (entry.isSymbolicLink()) {
        const linkStat = await fs.stat(absolute).catch(() => null);
        if (linkStat?.isDirectory()) {
          await walk(absolute, depth + 1);
          continue;
        }
      } else if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (entry.isFile() || entry.isSymbolicLink()) await consider(entryRelative, absolute);
    }
  };
  await walk(root, 0);
  return { ids, hashes };
}

function envLists(env: ProfileEnv | undefined) {
  const spec = env ?? {};
  return [
    ["server", spec.server, false],
    ["server", spec.serverSecrets, true],
    ["runner", spec.runner, false],
    ["runner", spec.runnerSecrets, true],
  ] as const;
}

export function namedEnv(
  source: NodeJS.ProcessEnv,
  names: readonly string[] | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names ?? []) {
    const value = source[name];
    if (typeof value !== "string" || value === "") throw new Error(`Missing env ${name}`);
    out[name] = value;
  }
  return out;
}

export function childEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { NX_DAEMON: "false" };
  for (const key of CHILD_ENV_KEYS) {
    if (source[key] !== undefined) base[key] = source[key];
  }
  return { ...base, ...extra };
}

function validateLiteralEnvMap(where: string, rawValues: unknown): void {
  if (rawValues === undefined) return;
  if (!isRecord(rawValues)) {
    throw new Error(`${where} values must be strings`);
  }
  for (const [key, value] of Object.entries(rawValues)) {
    if (typeof value !== "string") {
      throw new Error(`${where} values must be strings`);
    }
    if (SECRET_KEY.test(key) || URL_CREDENTIAL.test(value) || BEARER.test(value)) {
      throw new Error(
        `${where}.${key} looks like a secret; declare the name under env.*Secrets and supply it at run time`,
      );
    }
  }
}

function extractEnvSpec(raw: unknown): ProfileEnv | undefined {
  if (!isRecord(raw)) {
    throw new Error("Profile must be an object");
  }
  const serverEnvRaw = isRecord(raw.server) ? raw.server.env : undefined;
  const serverEnvMap = isRecord(serverEnvRaw) ? serverEnvRaw : undefined;
  const runEnvMap = isRecord(raw.runEnv) ? raw.runEnv : undefined;

  let parsedEnv: ProfileEnv | undefined;
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) {
      throw new Error("env must be an object of name lists");
    }
    for (const key of Object.keys(raw.env)) {
      if (!ENV_LISTS.has(key)) throw new Error(`Unknown env list: ${key}`);
    }
    const seen = new Set<string>();
    const rawEnv = raw.env;
    const validateList = (label: keyof ProfileEnv, value: unknown): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!isStringArray(value)) {
        throw new Error(`env.${label} must be an array of env names`);
      }
      for (const name of value) {
        if (!ENV_NAME.test(name)) throw new Error(`Invalid env name: ${name}`);
        if (
          seen.has(name) ||
          serverEnvMap?.[name] !== undefined ||
          runEnvMap?.[name] !== undefined
        ) {
          throw new Error(`Duplicate env name: ${name}`);
        }
        seen.add(name);
      }
      return [...value];
    };
    const server = validateList("server", rawEnv.server);
    const serverSecrets = validateList("serverSecrets", rawEnv.serverSecrets);
    const runner = validateList("runner", rawEnv.runner);
    const runnerSecrets = validateList("runnerSecrets", rawEnv.runnerSecrets);
    parsedEnv = {
      ...(server !== undefined ? { server } : {}),
      ...(serverSecrets !== undefined ? { serverSecrets } : {}),
      ...(runner !== undefined ? { runner } : {}),
      ...(runnerSecrets !== undefined ? { runnerSecrets } : {}),
    };
  }

  validateLiteralEnvMap("server.env", serverEnvRaw);
  validateLiteralEnvMap("runEnv", raw.runEnv);
  return parsedEnv;
}

export function assertLiteralEnv(profile: unknown): void {
  extractEnvSpec(profile);
}

export function bindRuntime(profile: unknown, source: NodeJS.ProcessEnv): EnvReceiptEntry[] {
  const env = extractEnvSpec(profile);
  const receipt: EnvReceiptEntry[] = [];
  for (const [target, names, secret] of envLists(env)) {
    for (const name of names ?? []) {
      namedEnv(source, [name]);
      receipt.push({ name, target, secret });
    }
  }
  return receipt;
}

export async function readAuthState(
  root: string,
  relative: string | undefined,
): Promise<AuthStateBinding | null> {
  if (!relative) return null;
  if (!isAuthStatePath(relative)) {
    throw new Error("authState must be a single file under .ui-verify/auth/");
  }
  const absolute = inside(root, relative);
  const stat = await fs.stat(absolute).catch(() => null);
  if (!stat?.isFile()) throw new Error(`Auth state not found: ${relative}`);
  // shortcut: Windows stat() cannot show owner-only mode, so other users on a shared Windows PC are not checked; switch to an ACL check if this runs on shared Windows machines.
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`Auth state must be an owner-only file: ${relative}`);
  }
  const raw = await fs.readFile(absolute);
  let parsed: unknown;
  try {
    parsed = parseJSONText(raw.toString());
  } catch {
    throw new Error(`Auth state is not JSON: ${relative}`);
  }
  const body = parse(authStateSchema, parsed, `auth state (${relative})`);
  const cookies = body.cookies ?? [];
  const now = Date.now() / 1000;
  let earliestExpiry: number | null = null;
  for (const cookie of cookies) {
    if (cookie.expires !== undefined && cookie.expires >= 0) {
      if (cookie.expires <= now) {
        throw new Error(`Auth cookie expired: ${cookie.name ?? "(unnamed)"}`);
      }
      earliestExpiry =
        earliestExpiry === null ? cookie.expires : Math.min(earliestExpiry, cookie.expires);
    }
  }
  return {
    path: absolute,
    receipt: {
      file: relative,
      sha256: hash(raw),
      cookies: cookies.map((cookie) => ({
        ...(cookie.name !== undefined ? { name: cookie.name } : {}),
        ...(cookie.domain !== undefined ? { domain: cookie.domain } : {}),
      })),
      earliestExpiry,
    },
  };
}

export function expand(argv: string[], replacements: Record<string, string | number>): string[] {
  return argv.map((arg) =>
    arg.replace(/\{([A-Z_]+)\}/g, (_, key: string) => {
      if (!Object.hasOwn(replacements, key)) throw new Error(`Unknown command placeholder: ${key}`);
      return String(replacements[key]);
    }),
  );
}

type ProfileServer = NonNullable<Profile["server"]>;

/** Validates the owned-server block of a fixture-mode profile. */
function parseServer(raw: unknown): ProfileServer {
  if (
    !isRecord(raw) ||
    !isStringArray(raw.command) ||
    !raw.command.length ||
    !raw.command.some((v) => v.includes("{PORT}"))
  ) {
    throw new Error("A run-owned server command with an allocated {PORT} is required");
  }
  const identityHeader = typeof raw.identityHeader === "string" ? raw.identityHeader : "";
  if (!/^[a-z0-9-]+$/i.test(identityHeader)) {
    throw new Error("server.identityHeader is required to verify run-owned server identity");
  }
  if (raw.env !== undefined && !isStringRecord(raw.env)) {
    throw new Error("server.env values must be strings");
  }
  if (raw.readyPath !== undefined && typeof raw.readyPath !== "string") {
    throw new Error("server.readyPath must be a string");
  }
  if (raw.timeoutMs !== undefined && typeof raw.timeoutMs !== "number") {
    throw new Error("server.timeoutMs must be a number");
  }
  return {
    command: raw.command,
    ...(typeof raw.readyPath === "string" ? { readyPath: raw.readyPath } : {}),
    ...(typeof raw.timeoutMs === "number" ? { timeoutMs: raw.timeoutMs } : {}),
    identityHeader,
    ...(isStringRecord(raw.env) ? { env: raw.env } : {}),
  };
}

/** Accepts an http or https URL without credentials, since the URL is written into evidence. */
export function parseBaseURL(value: unknown): string {
  if (typeof value !== "string" || !URL.canParse(value)) {
    throw new Error("baseURL must be an http or https URL");
  }
  const { protocol, username, password } = new URL(value);
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("baseURL must be an http or https URL");
  }
  if (username !== "" || password !== "") {
    throw new Error("baseURL must not contain credentials");
  }
  return value;
}

/** The line every external-app run states, so reviewers know nothing was isolated or masked. */
export const externalNotice = (url: string): string =>
  `External app at ${url}: not isolated, nothing masked`;

/** Validates an untrusted profile object against ui-verify v1 rules. */
export function parseProfile(raw: unknown, root: string): Profile {
  if (!isRecord(raw) || raw.version !== 1 || raw.approved !== true) {
    throw new Error("Review the project profile and set version: 1, approved: true before running");
  }
  let captureMode: CaptureMode | undefined;
  if (raw.captureMode !== undefined) {
    if (raw.captureMode !== "scoped" && raw.captureMode !== "full-page") {
      throw new Error("captureMode must be scoped or full-page");
    }
    captureMode = raw.captureMode;
  }
  for (const key of ["replay", "nativeVideo"]) {
    if (key in raw) {
      throw new Error(`Profile key \`${key}\` was removed; delete it from the profile`);
    }
  }
  const stateMode = raw.stateMode;
  if (stateMode !== "fixture" && stateMode !== "external") {
    throw new Error('stateMode must be "fixture" (owned server) or "external" (baseURL)');
  }
  if (raw.debugArtifacts !== undefined && typeof raw.debugArtifacts !== "boolean") {
    throw new Error("debugArtifacts must be true or false");
  }
  const rawProjects = raw.projects;
  const projectName = Array.isArray(rawProjects) ? rawProjects[0] : undefined;
  if (
    !Array.isArray(rawProjects) ||
    rawProjects.length !== 1 ||
    typeof projectName !== "string" ||
    !projectName ||
    /maintenance|stress|auth-capture|leak-profile/i.test(projectName)
  ) {
    throw new Error("Select exactly one explicitly safe Playwright project");
  }
  if (!isStringArray(raw.runCommand) || !raw.runCommand.some((v) => v.includes("{OVERLAY}"))) {
    throw new Error("runCommand must use the project-approved runner and include {OVERLAY}");
  }
  if (raw.runEnv !== undefined && !isStringRecord(raw.runEnv)) {
    throw new Error("runEnv values must be strings");
  }
  const hasServer = raw.server !== undefined;
  const hasBaseURL = raw.baseURL !== undefined;
  if (hasServer === hasBaseURL) {
    throw new Error("Set exactly one of server (fixture mode) or baseURL (external mode)");
  }
  if (hasServer && stateMode !== "fixture") throw new Error('server requires stateMode "fixture"');
  if (hasBaseURL && stateMode !== "external") {
    throw new Error('baseURL requires stateMode "external"');
  }
  const server = hasServer ? parseServer(raw.server) : undefined;
  const baseURL = hasBaseURL ? parseBaseURL(raw.baseURL) : undefined;
  const env = extractEnvSpec(raw);
  if (stateMode === "external" && (env?.server !== undefined || env?.serverSecrets !== undefined)) {
    throw new Error("env.server lists need an owned server (fixture mode)");
  }
  let authState: string | undefined;
  if (raw.authState !== undefined) {
    if (typeof raw.authState !== "string" || !isAuthStatePath(raw.authState)) {
      throw new Error("authState must be a single file under .ui-verify/auth/");
    }
    authState = raw.authState;
  }
  let viewport: { width: number; height: number } | undefined;
  if (raw.viewport !== undefined) {
    if (
      !isRecord(raw.viewport) ||
      typeof raw.viewport.width !== "number" ||
      typeof raw.viewport.height !== "number" ||
      !Number.isInteger(raw.viewport.width) ||
      !Number.isInteger(raw.viewport.height) ||
      raw.viewport.width < 320 ||
      raw.viewport.height < 240
    ) {
      throw new Error("Invalid viewport");
    }
    viewport = { width: raw.viewport.width, height: raw.viewport.height };
  }
  if (typeof raw.playwrightConfig !== "string") {
    throw new Error("playwrightConfig must be a relative project path");
  }
  if (raw.artifacts !== undefined && typeof raw.artifacts !== "string") {
    throw new Error("artifacts must be a relative project path");
  }
  if (raw.timeoutMs !== undefined && typeof raw.timeoutMs !== "number") {
    throw new Error("timeoutMs must be a number");
  }
  if (raw.caseTimeoutMs !== undefined && typeof raw.caseTimeoutMs !== "number") {
    throw new Error("caseTimeoutMs must be a number");
  }

  inside(root, raw.playwrightConfig);
  inside(root, raw.artifacts ?? ".ui-verify/runs");

  return {
    version: 1,
    approved: true,
    ...(typeof raw.root === "string" ? { root: raw.root } : {}),
    stateMode,
    ...(captureMode !== undefined ? { captureMode } : {}),
    ...(typeof raw.debugArtifacts === "boolean" ? { debugArtifacts: raw.debugArtifacts } : {}),
    playwrightConfig: raw.playwrightConfig,
    projects: [projectName],
    runCommand: raw.runCommand,
    ...(isStringRecord(raw.runEnv) ? { runEnv: raw.runEnv } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(authState !== undefined ? { authState } : {}),
    ...(server !== undefined ? { server } : {}),
    ...(baseURL !== undefined ? { baseURL } : {}),
    ...(viewport !== undefined ? { viewport } : {}),
    ...(typeof raw.timeoutMs === "number" ? { timeoutMs: raw.timeoutMs } : {}),
    ...(typeof raw.caseTimeoutMs === "number" ? { caseTimeoutMs: raw.caseTimeoutMs } : {}),
    ...(typeof raw.artifacts === "string" ? { artifacts: raw.artifacts } : {}),
  };
}

export async function loadProfile(
  file: string,
): Promise<{ profile: Profile; root: string; file: string }> {
  const resolved = path.resolve(file);
  const raw = await readJSON(resolved);
  const rawRoot = isRecord(raw) && typeof raw.root === "string" ? raw.root : ".";
  const root = await fs.realpath(path.resolve(path.dirname(resolved), rawRoot));
  const profile = parseProfile(raw, root);
  return { profile, root, file: resolved };
}

/** Validates an untrusted manifest JSON object against ui-verify v1 rules. */
export async function validateManifest(root: string, file: string): Promise<Manifest> {
  const raw = await readJSON(file);
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    !Array.isArray(raw.cases) ||
    !raw.cases.length ||
    raw.cases.length > 40
  ) {
    throw new Error("Manifest needs version 1 and 1-40 scoped cases");
  }
  if (raw.helpers !== undefined && !isStringArray(raw.helpers)) {
    throw new Error("Manifest helpers must be a string array");
  }
  if (raw.exclusions !== undefined && !isStringArray(raw.exclusions)) {
    throw new Error("Manifest exclusions must be a string array");
  }
  const ids = new Set<string>();
  const cases: ManifestCase[] = [];
  for (const item of raw.cases) {
    if (!isRecord(item)) throw new Error("Invalid case entry in manifest");
    const id = typeof item.id === "string" ? item.id : "";
    if (!/^[A-Z][A-Z0-9_-]{1,63}$/.test(id) || ids.has(id)) {
      throw new Error(`Invalid or duplicate case ID: ${String(item.id)}`);
    }
    ids.add(id);
    if (
      typeof item.requirement !== "string" ||
      !item.requirement ||
      typeof item.expected !== "string" ||
      !item.expected ||
      typeof item.file !== "string" ||
      !item.file
    ) {
      throw new Error(`${id} needs a requirement source, expected behavior and spec file`);
    }
    const evidence = item.evidence;
    const evidenceReason = typeof item.evidenceReason === "string" ? item.evidenceReason : undefined;
    if (evidence !== "page-video" && !(evidence === "none" && evidenceReason)) {
      throw new Error(`${id} needs page-video evidence or an explicit non-UI evidence reason`);
    }
    if (
      item.minimumAssertions !== undefined &&
      (typeof item.minimumAssertions !== "number" ||
        !Number.isInteger(item.minimumAssertions) ||
        item.minimumAssertions < 1)
    ) {
      throw new Error(`${id} minimumAssertions must be a positive integer`);
    }
    if (
      item.minimumVideos !== undefined &&
      (typeof item.minimumVideos !== "number" ||
        !Number.isInteger(item.minimumVideos) ||
        item.minimumVideos < 1)
    ) {
      throw new Error(`${id} minimumVideos must be a positive integer`);
    }
    await fs.access(inside(root, item.file));
    cases.push({
      id,
      file: item.file,
      requirement: item.requirement,
      expected: item.expected,
      evidence,
      ...(evidenceReason !== undefined ? { evidenceReason } : {}),
      ...(typeof item.minimumAssertions === "number"
        ? { minimumAssertions: item.minimumAssertions }
        : {}),
      ...(typeof item.minimumVideos === "number" ? { minimumVideos: item.minimumVideos } : {}),
    });
  }
  return {
    version: 1,
    ...(isStringArray(raw.helpers) ? { helpers: raw.helpers } : {}),
    cases,
    ...(isStringArray(raw.exclusions) ? { exclusions: raw.exclusions } : {}),
  };
}

/** Validates a frozen contract object read from JSON on disk. */
export function parseContract(raw: unknown): Contract {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    typeof raw.createdAt !== "string" ||
    typeof raw.root !== "string" ||
    typeof raw.profileFile !== "string" ||
    typeof raw.manifestFile !== "string" ||
    typeof raw.profileHash !== "string" ||
    typeof raw.manifestHash !== "string" ||
    typeof raw.hash !== "string" ||
    !isStringRecord(raw.files) ||
    !isRecord(raw.manifest) ||
    !Array.isArray(raw.manifest.cases)
  ) {
    throw new Error("Invalid contract.json");
  }
  const profile = parseProfile(raw.profile, raw.root);
  const cases: ManifestCase[] = raw.manifest.cases.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.file !== "string" ||
      typeof item.requirement !== "string" ||
      typeof item.expected !== "string" ||
      (item.evidence !== "page-video" && item.evidence !== "none")
    ) {
      throw new Error("Invalid manifest case in contract.json");
    }
    return {
      id: item.id,
      file: item.file,
      requirement: item.requirement,
      expected: item.expected,
      evidence: item.evidence,
      ...(typeof item.evidenceReason === "string" ? { evidenceReason: item.evidenceReason } : {}),
      ...(typeof item.minimumAssertions === "number"
        ? { minimumAssertions: item.minimumAssertions }
        : {}),
      ...(typeof item.minimumVideos === "number" ? { minimumVideos: item.minimumVideos } : {}),
    };
  });
  return {
    version: 1,
    createdAt: raw.createdAt,
    root: raw.root,
    profile,
    profileFile: raw.profileFile,
    manifestFile: raw.manifestFile,
    profileHash: raw.profileHash,
    manifestHash: raw.manifestHash,
    manifest: {
      version: 1,
      ...(isStringArray(raw.manifest.helpers) ? { helpers: raw.manifest.helpers } : {}),
      cases,
      ...(isStringArray(raw.manifest.exclusions) ? { exclusions: raw.manifest.exclusions } : {}),
    },
    files: raw.files,
    hash: raw.hash,
  };
}

export async function freeze(
  profileFile: string,
  manifestFile: string,
  output: string,
): Promise<Contract> {
  const loaded = await loadProfile(profileFile);
  const manifest = await validateManifest(loaded.root, path.resolve(manifestFile));
  const files = new Set([
    ...manifest.cases.map((c) => c.file),
    ...(manifest.helpers ?? []),
    loaded.profile.playwrightConfig,
  ]);
  const hashes: Record<string, string> = {};
  const credentials = await credentialFiles(loaded.root);
  // Follow literal relative imports. Computed imports/TS aliases require explicit helpers.
  for (const name of files) {
    const absolute = inside(loaded.root, name);
    if (credentialPath(name)) {
      throw new Error("Credentials/auth state cannot be contract inputs");
    }
    const realRoot = await fs.realpath(loaded.root);
    const realInput = await fs.realpath(absolute);
    if (!realInput.startsWith(realRoot + path.sep)) {
      throw new Error(`Contract input resolves outside project: ${name}`);
    }
    const inputStat = await fs.stat(realInput);
    if (
      credentialPath(path.relative(realRoot, realInput)) ||
      credentials.ids.has(`${inputStat.dev}:${inputStat.ino}`)
    ) {
      throw new Error("Credentials/auth state cannot be contract inputs");
    }
    const content = await fs.readFile(absolute);
    const digest = hash(content);
    if (credentials.hashes.has(digest)) {
      throw new Error("Credentials/auth state cannot be contract inputs");
    }
    hashes[name] = digest;
    if (!/\.[cm]?[jt]sx?$/.test(name)) continue;
    const imports = [
      ...content
        .toString()
        .matchAll(/(?:from\s*|import\s*\(|require\s*\(|import\s*)['"](\.[^'"]+)['"]/g),
    ].flatMap((m) => (m[1] ? [m[1]] : []));
    for (const imported of imports) {
      const base = path.resolve(path.dirname(absolute), imported);
      const candidates = [
        base,
        ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.js"].map(
          (ext) => base + ext,
        ),
      ];
      let found: string | undefined;
      for (const candidate of candidates) {
        if (
          await fs.stat(candidate).then(
            (s) => s.isFile(),
            () => false,
          )
        ) {
          found = candidate;
          break;
        }
      }
      if (!found) throw new Error(`Unresolved relative import ${imported} in ${name}`);
      const relative = path.relative(loaded.root, found);
      inside(loaded.root, relative);
      files.add(relative);
    }
  }
  const body: Omit<Contract, "hash"> = {
    version: 1,
    createdAt: new Date().toISOString(),
    root: loaded.root,
    profile: loaded.profile,
    profileFile: loaded.file,
    manifestFile: path.resolve(manifestFile),
    profileHash: hash(await fs.readFile(loaded.file)),
    manifestHash: hash(await fs.readFile(manifestFile)),
    manifest,
    files: hashes,
  };
  const contract: Contract = {
    ...body,
    hash: hash(JSON.stringify(body)),
  };
  await writeJSON(output, contract);
  return contract;
}

export async function verifyContract(contract: Contract): Promise<void> {
  const { hash: expected, ...body } = contract;
  if (hash(JSON.stringify(body)) !== expected) throw new Error("Frozen contract metadata changed");
  if (
    hash(await fs.readFile(contract.profileFile)) !== contract.profileHash ||
    hash(await fs.readFile(contract.manifestFile)) !== contract.manifestHash
  ) {
    throw new Error("Profile/manifest changed after freeze");
  }
  for (const [name, digest] of Object.entries(contract.files)) {
    if (hash(await fs.readFile(inside(contract.root, name))) !== digest) {
      throw new Error(`Frozen executable input changed: ${name}`);
    }
  }
}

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
    if (name.split("/").includes(".ui-verify") || name.endsWith(".config.ui-verify.ts")) continue;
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

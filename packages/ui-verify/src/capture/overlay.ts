import type { PlaywrightTestConfig, PlaywrightTestProject } from "@playwright/test";

type Use = PlaywrightTestConfig["use"];

export type OverlayProjectErrorCode = "no-chromium-project" | "project-not-found" | "project-has-dependencies";

export class OverlayProjectError extends Error {
  readonly code: OverlayProjectErrorCode;

  constructor(code: OverlayProjectErrorCode, message: string) {
    super(`${message} Set playwrightProject in ui-verify.json to a Chromium project with no dependencies.`);
    this.name = "OverlayProjectError";
    this.code = code;
  }
}

export type OverlayProjectSelection =
  | { ok: true; project: PlaywrightTestProject }
  | { ok: false; error: OverlayProjectError };

/**
 * Playwright merges the config `use` with the project `use`, then runs `browserName`, else a
 * device's `defaultBrowserType`, else Chromium.
 */
function browserOf(projectUse: Use, baseUse: Use): string {
  const use = { ...baseUse, ...projectUse };
  return use.browserName ?? use.defaultBrowserType ?? "chromium";
}

function hasLinks(project: PlaywrightTestProject): boolean {
  return (project.dependencies?.length ?? 0) > 0 || Boolean(project.teardown);
}

function nameOf(project: PlaywrightTestProject): string {
  return project.name || "(unnamed)";
}

function isolationError(project: PlaywrightTestProject): OverlayProjectError | null {
  const links = [
    ...(project.dependencies ?? []).map((d) => `dependency "${d}"`),
    ...(project.teardown ? [`teardown "${project.teardown}"`] : []),
  ];
  if (links.length === 0) return null;
  return new OverlayProjectError(
    "project-has-dependencies",
    `Playwright project "${nameOf(project)}" has ${links.join(", ")}; ui-verify runs one project on its own.`,
  );
}

/**
 * Picks the one Playwright project `check` runs: `projectName` (`playwrightProject`) when set,
 * otherwise the first Chromium project that no other project runs as a dependency or teardown.
 */
export function selectOverlayProject(
  projects: readonly PlaywrightTestProject[],
  options: { projectName?: string; baseUse?: Use } = {},
): OverlayProjectSelection {
  const fail = (code: OverlayProjectErrorCode, message: string): OverlayProjectSelection => ({
    ok: false,
    error: new OverlayProjectError(code, message),
  });
  const names = projects.map(nameOf).join(", ") || "none";
  let chosen: PlaywrightTestProject | undefined;
  if (options.projectName !== undefined) {
    chosen = projects.find((p) => p.name === options.projectName);
    if (!chosen) return fail("project-not-found", `Playwright project "${options.projectName}" was not found (projects: ${names}).`);
    const browser = browserOf(chosen.use, options.baseUse);
    if (browser !== "chromium") return fail("no-chromium-project", `Playwright project "${options.projectName}" runs ${browser}, not Chromium.`);
  } else {
    const linked = new Set(projects.flatMap((p) => [...(p.dependencies ?? []), ...(p.teardown ? [p.teardown] : [])]));
    const candidates = projects.filter((p) => browserOf(p.use, options.baseUse) === "chromium" && !(p.name && linked.has(p.name)));
    chosen = candidates.find((p) => !hasLinks(p)) ?? candidates[0];
    if (!chosen) return fail("no-chromium-project", `No Chromium project found in the Playwright config (projects: ${names}).`);
  }
  const error = isolationError(chosen);
  return error ? { ok: false, error } : { ok: true, project: chosen };
}

export interface OverlayConfigOptions {
  testsDirAbs: string;
  outputDir: string;
  verdictsPath: string;
  reporterPath: string;
  baseURL: string;
  timeoutMs: number;
  globalTimeoutMs?: number;
  playwrightProject?: string;
}

/** Builds a serial, zero-retry Playwright config overlaying `base` for `ui-verify check`. */
export function buildOverlayConfig(base: PlaywrightTestConfig | undefined, options: OverlayConfigOptions): PlaywrightTestConfig {
  const forcedUse: NonNullable<Use> = { baseURL: options.baseURL, trace: "off", video: "off", screenshot: "off" };
  const projects = base?.projects ?? [];
  let selected: PlaywrightTestProject[] | undefined;
  if (projects.length > 0 || options.playwrightProject !== undefined) {
    const selection = selectOverlayProject(projects, {
      ...(options.playwrightProject !== undefined ? { projectName: options.playwrightProject } : {}),
      baseUse: base?.use,
    });
    if (!selection.ok) throw selection.error;
    const chosen = selection.project;
    selected = [{ ...chosen, retries: 0, repeatEach: 1, use: { ...base?.use, ...chosen.use, ...forcedUse } }];
  } else {
    const browser = browserOf(undefined, base?.use);
    if (browser !== "chromium") throw new OverlayProjectError("no-chromium-project", `The Playwright config runs ${browser}, not Chromium.`);
  }
  return {
    ...base,
    testDir: base?.testDir ?? options.testsDirAbs,
    globalSetup: undefined,
    globalTeardown: undefined,
    webServer: undefined,
    workers: 1,
    fullyParallel: false,
    retries: 0,
    repeatEach: 1,
    forbidOnly: true,
    preserveOutput: "always",
    maxFailures: 0,
    timeout: base?.timeout ?? options.timeoutMs,
    ...(options.globalTimeoutMs !== undefined ? { globalTimeout: options.globalTimeoutMs } : {}),
    outputDir: options.outputDir,
    reporter: [[options.reporterPath, { outputFile: options.verdictsPath }]],
    use: { ...base?.use, ...forcedUse },
    ...(selected !== undefined ? { projects: selected } : {}),
  };
}

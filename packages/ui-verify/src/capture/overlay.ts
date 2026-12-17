import type { PlaywrightTestConfig, PlaywrightTestProject } from "@playwright/test";

export type OverlayProjectErrorCode =
  | "no-chromium-project"
  | "project-not-found"
  | "project-has-dependencies";

export class OverlayProjectError extends Error {
  readonly code: OverlayProjectErrorCode;
  readonly projectName?: string;
  readonly dependencies?: readonly string[];
  readonly teardown?: string;

  constructor(
    code: OverlayProjectErrorCode,
    message: string,
    details: {
      projectName?: string;
      dependencies?: readonly string[];
      teardown?: string;
    } = {},
  ) {
    super(message);
    this.name = "OverlayProjectError";
    this.code = code;
    this.projectName = details.projectName;
    this.dependencies = details.dependencies;
    this.teardown = details.teardown;
  }
}

export type OverlayProjectSelection =
  | { ok: true; project: PlaywrightTestProject }
  | { ok: false; error: OverlayProjectError };

function resolvedBrowser(
  project: PlaywrightTestProject,
  baseUse?: PlaywrightTestConfig["use"],
): string | undefined {
  return (
    project.use?.browserName ??
    project.use?.defaultBrowserType ??
    baseUse?.browserName ??
    baseUse?.defaultBrowserType
  );
}

function isChromiumProject(
  project: PlaywrightTestProject,
  baseUse?: PlaywrightTestConfig["use"],
): boolean {
  const browser = resolvedBrowser(project, baseUse);
  if (browser !== undefined) return browser === "chromium";
  return !/firefox|webkit|safari/i.test(project.name ?? "");
}

function checkProjectIsolation(
  project: PlaywrightTestProject,
  fallbackName?: string,
): OverlayProjectError | null {
  const deps = (project.dependencies ?? []).filter(Boolean);
  const teardown = project.teardown;
  if (deps.length === 0 && !teardown) return null;
  const projectName = project.name ?? fallbackName ?? "(unnamed)";
  const reasons: string[] = [];
  if (deps.length > 0) reasons.push(`dependencies [${deps.join(", ")}]`);
  if (teardown) reasons.push(`teardown "${teardown}"`);
  return new OverlayProjectError(
    "project-has-dependencies",
    `Playwright project "${projectName}" has ${reasons.join(" and ")}; dependencies and teardown must be isolated and represented explicitly. Set playwrightProject in ui-verify.json to a fixture-only Chromium project.`,
    {
      projectName,
      ...(deps.length > 0 ? { dependencies: deps } : {}),
      ...(teardown ? { teardown } : {}),
    },
  );
}

/**
 * Selects one Chromium Playwright project from `projects`.
 * Uses `projectName` (`playwrightProject`) when provided, or the first Chromium project otherwise.
 */
export function selectOverlayProject(
  projects: readonly PlaywrightTestProject[],
  options: {
    projectName?: string;
    baseUse?: PlaywrightTestConfig["use"];
  } = {},
): OverlayProjectSelection {
  if (options.projectName !== undefined) {
    const chosen = projects.find((p) => p.name === options.projectName);
    if (!chosen) {
      const available = projects
        .map((p) => p.name)
        .filter((name): name is string => typeof name === "string" && name.length > 0);
      const availableNote =
        available.length > 0
          ? ` Available projects: ${available.join(", ")}.`
          : " No projects are configured.";
      return {
        ok: false,
        error: new OverlayProjectError(
          "project-not-found",
          `Playwright project "${options.projectName}" was not found.${availableNote} Set playwrightProject in ui-verify.json to an existing Chromium project.`,
          { projectName: options.projectName },
        ),
      };
    }
    const browser = resolvedBrowser(chosen, options.baseUse);
    if (browser !== undefined && browser !== "chromium") {
      return {
        ok: false,
        error: new OverlayProjectError(
          "no-chromium-project",
          `Playwright project "${options.projectName}" uses "${browser}", not Chromium. Set playwrightProject in ui-verify.json to a Chromium project.`,
          { projectName: options.projectName },
        ),
      };
    }
    const depError = checkProjectIsolation(chosen, options.projectName);
    if (depError) return { ok: false, error: depError };
    return { ok: true, project: chosen };
  }

  const candidates = projects.filter((p) => isChromiumProject(p, options.baseUse));
  if (candidates.length === 0) {
    const names = projects.map((p) => p.name || "(unnamed)").join(", ");
    return {
      ok: false,
      error: new OverlayProjectError(
        "no-chromium-project",
        `No Chromium project found in Playwright config (found: ${names || "none"}). Add a Chromium project or set playwrightProject in ui-verify.json.`,
      ),
    };
  }

  const depTargets = new Set(
    projects.flatMap((p) => [
      ...(p.dependencies ?? []),
      ...(typeof p.teardown === "string" ? [p.teardown] : []),
    ]),
  );
  const nonDep = candidates.filter((p) => !p.name || !depTargets.has(p.name));
  const pool = nonDep.length > 0 ? nonDep : candidates;
  const chosen =
    pool.find((p) => (p.use?.browserName ?? p.use?.defaultBrowserType) === "chromium") ??
    pool.find((p) => /chrom/i.test(p.name ?? "")) ??
    pool[0];
  if (!chosen) {
    return {
      ok: false,
      error: new OverlayProjectError(
        "no-chromium-project",
        "No Chromium project found in Playwright config. Set playwrightProject in ui-verify.json.",
      ),
    };
  }
  const depError = checkProjectIsolation(chosen);
  if (depError) return { ok: false, error: depError };
  return { ok: true, project: chosen };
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
export function buildOverlayConfig(
  base: PlaywrightTestConfig | undefined,
  options: OverlayConfigOptions,
): PlaywrightTestConfig {
  const forcedUse: NonNullable<PlaywrightTestConfig["use"]> = {
    baseURL: options.baseURL,
    trace: "off",
    video: "off",
    screenshot: "off",
  };
  const rawProjects = Array.isArray(base?.projects) ? base.projects : [];
  let selectedProjects: PlaywrightTestProject[] | undefined;
  if (rawProjects.length > 0 || options.playwrightProject !== undefined) {
    const selection = selectOverlayProject(rawProjects, {
      ...(options.playwrightProject !== undefined
        ? { projectName: options.playwrightProject }
        : {}),
      ...(base?.use !== undefined ? { baseUse: base.use } : {}),
    });
    if (!selection.ok) {
      throw selection.error;
    }
    const chosen = selection.project;
    selectedProjects = [
      {
        ...chosen,
        retries: 0,
        repeatEach: 1,
        use: {
          ...(base?.use ?? {}),
          ...(chosen.use ?? {}),
          ...forcedUse,
        },
      },
    ];
  }

  return {
    ...(base ?? {}),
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
    ...(options.globalTimeoutMs !== undefined
      ? { globalTimeout: options.globalTimeoutMs }
      : {}),
    outputDir: options.outputDir,
    reporter: [[options.reporterPath, { outputFile: options.verdictsPath }]],
    use: {
      ...(base?.use ?? {}),
      ...forcedUse,
    },
    ...(selectedProjects !== undefined ? { projects: selectedProjects } : {}),
  };
}

export type ToolName = "bun" | "git" | "gh";

export type SemverVersion = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
};

export type ToolSpec = {
  readonly tool: ToolName;
  readonly args: readonly string[];
  readonly minimumVersion: SemverVersion;
};

export type RunnerOutcome =
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly kind: "spawn-error";
      readonly message: string;
    };

export type CommandRunner = (command: string, args: readonly string[]) => Promise<RunnerOutcome>;

export type ToolCheckResult =
  | {
      readonly kind: "ok";
      readonly tool: ToolName;
      readonly version: string;
      readonly minimumVersion: string;
    }
  | {
      readonly kind: "outdated";
      readonly tool: ToolName;
      readonly version: string;
      readonly minimumVersion: string;
    }
  | {
      readonly kind: "missing";
      readonly tool: ToolName;
      readonly minimumVersion: string;
      readonly reason: string;
    }
  | {
      readonly kind: "error";
      readonly tool: ToolName;
      readonly minimumVersion: string;
      readonly reason: string;
    };

export type DoctorReport = {
  readonly ok: boolean;
  readonly checks: readonly ToolCheckResult[];
};

const SEMVER_PATTERN = /(\d+)\.(\d+)\.(\d+)/;

/** Parses the first `MAJOR.MINOR.PATCH` version token from command output. */
export function parseSemver(text: string): SemverVersion | undefined {
  const match = SEMVER_PATTERN.exec(text);
  if (match === null) return undefined;
  const majorText = match[1];
  const minorText = match[2];
  const patchText = match[3];
  if (majorText === undefined || minorText === undefined || patchText === undefined) {
    return undefined;
  }
  const major = Number.parseInt(majorText, 10);
  const minor = Number.parseInt(minorText, 10);
  const patch = Number.parseInt(patchText, 10);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return undefined;
  }
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

/** Returns negative when `left < right`, 0 when equal, positive when `left > right`. */
export function compareSemver(left: SemverVersion, right: SemverVersion): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function semverConst(major: number, minor: number, patch: number): SemverVersion {
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

export const DEFAULT_TOOL_SPECS: readonly ToolSpec[] = [
  { tool: "bun", args: ["--version"], minimumVersion: semverConst(1, 2, 0) },
  { tool: "git", args: ["--version"], minimumVersion: semverConst(2, 30, 0) },
  { tool: "gh", args: ["--version"], minimumVersion: semverConst(2, 0, 0) },
];

export async function defaultCommandRunner(
  command: string,
  args: readonly string[],
): Promise<RunnerOutcome> {
  try {
    const proc = Bun.spawn([command, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { kind: "exited", exitCode, stdout, stderr };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "spawn-error", message };
  }
}

async function checkSingleTool(spec: ToolSpec, runner: CommandRunner): Promise<ToolCheckResult> {
  const outcome = await runner(spec.tool, spec.args);
  if (outcome.kind === "spawn-error") {
    return {
      kind: "missing",
      tool: spec.tool,
      minimumVersion: spec.minimumVersion.raw,
      reason: outcome.message,
    };
  }
  if (outcome.exitCode !== 0) {
    const detail = outcome.stderr.trim() || outcome.stdout.trim() || `exit code ${outcome.exitCode}`;
    return {
      kind: "error",
      tool: spec.tool,
      minimumVersion: spec.minimumVersion.raw,
      reason: detail,
    };
  }

  const combined = `${outcome.stdout}\n${outcome.stderr}`;
  const parsed = parseSemver(combined);
  if (parsed === undefined) {
    return {
      kind: "error",
      tool: spec.tool,
      minimumVersion: spec.minimumVersion.raw,
      reason: `could not parse version from "${outcome.stdout.trim()}"`,
    };
  }

  if (compareSemver(parsed, spec.minimumVersion) < 0) {
    return {
      kind: "outdated",
      tool: spec.tool,
      version: parsed.raw,
      minimumVersion: spec.minimumVersion.raw,
    };
  }

  return {
    kind: "ok",
    tool: spec.tool,
    version: parsed.raw,
    minimumVersion: spec.minimumVersion.raw,
  };
}

/** Checks all prerequisite CLI tools and returns a structured report. */
export async function runDoctor(options?: {
  readonly runner?: CommandRunner;
  readonly specs?: readonly ToolSpec[];
}): Promise<DoctorReport> {
  const runner = options?.runner ?? defaultCommandRunner;
  const specs = options?.specs ?? DEFAULT_TOOL_SPECS;

  const checks: ToolCheckResult[] = [];
  for (const spec of specs) {
    checks.push(await checkSingleTool(spec, runner));
  }
  const ok = checks.every((check) => check.kind === "ok");
  return { ok, checks };
}

export function formatHumanReport(report: DoctorReport): string {
  const lines = report.checks.map((check) => {
    switch (check.kind) {
      case "ok":
        return `[ok]   ${check.tool} ${check.version} (>= ${check.minimumVersion})`;
      case "outdated":
        return `[fail] ${check.tool} ${check.version} (requires >= ${check.minimumVersion})`;
      case "missing":
        return `[fail] ${check.tool} missing (requires >= ${check.minimumVersion}): ${check.reason}`;
      case "error":
        return `[fail] ${check.tool} error (requires >= ${check.minimumVersion}): ${check.reason}`;
      default: {
        const _exhaustive: never = check;
        return _exhaustive;
      }
    }
  });
  lines.push(report.ok ? "repo-doctor passed." : "repo-doctor failed.");
  return `${lines.join("\n")}\n`;
}

export function formatJsonReport(report: DoctorReport): string {
  const payload = {
    ok: report.ok,
    checks: report.checks.map((check) => {
      switch (check.kind) {
        case "ok":
        case "outdated":
          return {
            tool: check.tool,
            ok: check.kind === "ok",
            status: check.kind,
            version: check.version,
            minimumVersion: check.minimumVersion,
          };
        case "missing":
        case "error":
          return {
            tool: check.tool,
            ok: false,
            status: check.kind,
            minimumVersion: check.minimumVersion,
            reason: check.reason,
          };
        default: {
          const _exhaustive: never = check;
          return _exhaustive;
        }
      }
    }),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export type CliArgs =
  | { readonly kind: "run"; readonly json: boolean; readonly help: boolean }
  | { readonly kind: "invalid"; readonly message: string };

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      return { kind: "invalid", message: `unknown argument: ${arg}` };
    }
  }
  return { kind: "run", json, help };
}

function formatUsage(): string {
  return [
    "Usage: bun run src/cli.ts [options]",
    "",
    "Options:",
    "  --json       Print structured JSON status",
    "  -h, --help   Show this help text",
  ].join("\n") + "\n";
}

/** CLI entrypoint returning the process exit code. */
export async function executeCli(
  argv: readonly string[],
  deps?: {
    readonly runner?: CommandRunner;
    readonly writeOut?: (text: string) => void;
    readonly writeErr?: (text: string) => void;
  },
): Promise<number> {
  const writeOut = deps?.writeOut ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps?.writeErr ?? ((text: string) => process.stderr.write(text));

  const parsed = parseCliArgs(argv);
  if (parsed.kind === "invalid") {
    writeErr(`${parsed.message}\n`);
    return 1;
  }
  if (parsed.help) {
    writeOut(formatUsage());
    return 0;
  }

  const report = await runDoctor(
    deps?.runner === undefined ? undefined : { runner: deps.runner },
  );
  writeOut(parsed.json ? formatJsonReport(report) : formatHumanReport(report));
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  const exitCode = await executeCli(process.argv.slice(2));
  process.exit(exitCode);
}

#!/usr/bin/env bun
import {
  BabysitSchemaError,
  CliUsageError,
  DEFAULT_MAX_FLAKY_RETRIES,
  DEFAULT_POLL_SECONDS,
  GhCommandError,
  type CliCommand,
  type OnceOutput,
  type PrTarget,
  type WatchRunOptions,
  type WatcherDeps,
} from "./types";
import {
  checkGhDoctor,
  collectSnapshot,
  createDefaultDeps,
  isValidRepoSlug,
  normalizeBotKeywords,
  parsePrSpec,
  retryFailedNow,
  runWatch,
} from "./watch";

export type CliOverrides = {
  readonly deps?: Partial<WatcherDeps>;
  readonly writeOut?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
  readonly signal?: AbortSignal;
};

const INTEGER_PATTERN = /^-?\d+$/;

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { readonly value: string; readonly nextIndex: number } {
  const arg = argv[index] ?? "";
  const prefix = `${flag}=`;
  if (arg.startsWith(prefix)) {
    const value = arg.slice(prefix.length);
    if (value === "") throw new CliUsageError(`${flag} requires a value`);
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new CliUsageError(`${flag} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseIntegerFlag(raw: string, flag: string): number {
  if (!INTEGER_PATTERN.test(raw)) {
    throw new CliUsageError(`${flag} must be an integer`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new CliUsageError(`${flag} must be a valid integer`);
  }
  return parsed;
}

/** Parses and validates CLI arguments into a discriminated command. */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  let prTarget: PrTarget = { kind: "auto" };
  let repo: string | undefined;
  let pollSeconds = DEFAULT_POLL_SECONDS;
  let maxFlakyRetries = DEFAULT_MAX_FLAKY_RETRIES;
  let stateFile: string | undefined;
  const rawBotKeywords: string[] = [];
  let once = false;
  let watch = false;
  let retryFailedNowFlag = false;
  let json = false;
  let doctor = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--watch") {
      watch = true;
    } else if (arg === "--retry-failed-now") {
      retryFailedNowFlag = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--pr" || arg.startsWith("--pr=")) {
      const read = readFlagValue(argv, index, "--pr");
      try {
        prTarget = parsePrSpec(read.value);
      } catch (error) {
        throw new CliUsageError(error instanceof Error ? error.message : String(error));
      }
      index = read.nextIndex;
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      const read = readFlagValue(argv, index, "--repo");
      if (!isValidRepoSlug(read.value)) {
        throw new CliUsageError("--repo must use OWNER/REPO format");
      }
      repo = read.value;
      index = read.nextIndex;
    } else if (arg === "--poll-seconds" || arg.startsWith("--poll-seconds=")) {
      const read = readFlagValue(argv, index, "--poll-seconds");
      const parsed = parseIntegerFlag(read.value, "--poll-seconds");
      if (parsed <= 0) {
        throw new CliUsageError("--poll-seconds must be > 0");
      }
      pollSeconds = parsed;
      index = read.nextIndex;
    } else if (arg === "--max-flaky-retries" || arg.startsWith("--max-flaky-retries=")) {
      const read = readFlagValue(argv, index, "--max-flaky-retries");
      const parsed = parseIntegerFlag(read.value, "--max-flaky-retries");
      if (parsed < 0) {
        throw new CliUsageError("--max-flaky-retries must be >= 0");
      }
      maxFlakyRetries = parsed;
      index = read.nextIndex;
    } else if (arg === "--state-file" || arg.startsWith("--state-file=")) {
      const read = readFlagValue(argv, index, "--state-file");
      if (read.value.trim() === "") {
        throw new CliUsageError("--state-file must be non-empty");
      }
      stateFile = read.value;
      index = read.nextIndex;
    } else if (arg === "--bot-keywords" || arg.startsWith("--bot-keywords=")) {
      const read = readFlagValue(argv, index, "--bot-keywords");
      rawBotKeywords.push(read.value);
      index = read.nextIndex;
    } else {
      throw new CliUsageError(`unknown argument: ${arg}`);
    }
  }

  if (help) return { kind: "help" };

  if (doctor) {
    if (once || watch || retryFailedNowFlag) {
      throw new CliUsageError("--doctor cannot be combined with --once, --watch, or --retry-failed-now");
    }
    return { kind: "doctor", json };
  }

  if (watch && retryFailedNowFlag) {
    throw new CliUsageError("--watch cannot be combined with --retry-failed-now");
  }
  if (once && watch) {
    throw new CliUsageError("--once cannot be combined with --watch");
  }
  if (once && retryFailedNowFlag) {
    throw new CliUsageError("--once cannot be combined with --retry-failed-now");
  }

  let botKeywords: string[];
  try {
    botKeywords = normalizeBotKeywords(rawBotKeywords);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }

  const options: WatchRunOptions = {
    prTarget,
    pollSeconds,
    maxFlakyRetries,
    botKeywords,
    json,
    ...(repo !== undefined ? { repo } : {}),
    ...(stateFile !== undefined ? { stateFile } : {}),
  };

  if (retryFailedNowFlag) return { kind: "retry_failed_now", options };
  if (watch) return { kind: "watch", options };
  return { kind: "once", options };
}

/** Returns CLI usage text. */
export function formatUsage(): string {
  return (
    [
      "Usage: babysit-pr [options]",
      "",
      "Watch GitHub PR CI checks, mergeability, and review activity.",
      "",
      "Options:",
      "  --pr <target>            PR target: auto, number, or URL (default: auto)",
      "  --repo <owner/repo>      Optional OWNER/REPO override",
      "  --poll-seconds <n>       Watch poll interval in seconds (default: 30)",
      "  --max-flaky-retries <n>  Max rerun cycles per head SHA (default: 3)",
      "  --state-file <path>      Path to watcher state JSON file",
      "  --bot-keywords <list>    Comma-separated review bot login keywords (default: codex,github-actions)",
      "  --once                   Emit one snapshot JSON object and exit (default)",
      "  --watch                  Continuously emit JSONL snapshot events",
      "  --retry-failed-now       Rerun failed jobs for current failed workflow runs",
      "  --json                   Emit machine-readable JSON output",
      "  --doctor                 Check gh CLI availability and exit",
      "  -h, --help               Show this help text",
    ].join("\n") + "\n"
  );
}

/** Runs the CLI entrypoint and returns the process exit code. */
export async function executeCli(
  argv: readonly string[],
  overrides?: CliOverrides,
): Promise<number> {
  const writeOut = overrides?.writeOut ?? ((text: string) => process.stdout.write(text));
  const writeErr = overrides?.writeErr ?? ((text: string) => process.stderr.write(text));
  const defaults = createDefaultDeps();
  const deps: WatcherDeps = {
    gh: overrides?.deps?.gh ?? defaults.gh,
    stateStore: overrides?.deps?.stateStore ?? defaults.stateStore,
    clock: overrides?.deps?.clock ?? defaults.clock,
    sleeper: overrides?.deps?.sleeper ?? defaults.sleeper,
  };

  try {
    const command = parseCliArgs(argv);

    switch (command.kind) {
      case "help": {
        writeOut(formatUsage());
        return 0;
      }
      case "doctor": {
        const report = await checkGhDoctor(deps.gh);
        writeOut(`${JSON.stringify(report, null, 2)}\n`);
        if (!report.ok) {
          writeErr(`babysit-pr doctor error: ${report.gh.error}\n`);
          return 1;
        }
        return 0;
      }
      case "once": {
        const { snapshot, stateFile } = await collectSnapshot(command.options, deps);
        const output: OnceOutput = { ...snapshot, state_file: stateFile };
        writeOut(`${JSON.stringify(output)}\n`);
        return 0;
      }
      case "retry_failed_now": {
        const result = await retryFailedNow(command.options, deps);
        writeOut(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case "watch": {
        return await runWatch(
          command.options,
          deps,
          (event) => writeOut(`${JSON.stringify(event)}\n`),
          overrides?.signal,
        );
      }
      default: {
        const _exhaustive: never = command;
        return _exhaustive;
      }
    }
  } catch (error) {
    if (
      error instanceof CliUsageError ||
      error instanceof BabysitSchemaError ||
      error instanceof GhCommandError
    ) {
      writeErr(`babysit-pr error: ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    writeErr(`babysit-pr error: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  let interrupted = false;
  const onSignal = (): void => {
    interrupted = true;
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const exitCode = await executeCli(process.argv.slice(2), {
    signal: controller.signal,
  });
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  process.exit(interrupted ? 130 : exitCode);
}

import { cp, lstat, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import {
  SchemaError,
  compareStrings,
  discoverPackages,
  discoverSkills,
  isMissingPathError,
  isPromotedBucket,
  type PackageDescriptor,
  type SkillDescriptor,
} from "./schemas";

export type InstallOptions = {
  readonly rootDir: string;
  readonly targetDir: string;
  readonly includeCore: boolean;
  readonly includeAll: boolean;
  readonly requestedSkills: readonly string[];
  readonly copy: boolean;
  readonly dryRun: boolean;
  readonly doctor: boolean;
  readonly help: boolean;
};

export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type DoctorRunner = (pkg: PackageDescriptor) => Promise<CommandResult>;

export type InstallAction =
  | {
      readonly kind: "symlink" | "copy";
      readonly skill: string;
      readonly bucket: SkillDescriptor["bucket"];
      readonly source: string;
      readonly destination: string;
    }
  | {
      readonly kind: "doctor";
      readonly pkg: string;
      readonly cwd: string;
      readonly command: string;
    };

export type InstallResult = {
  readonly installed: readonly SkillDescriptor[];
  readonly actions: readonly InstallAction[];
  readonly doctorResults: readonly {
    readonly pkg: PackageDescriptor;
    readonly result: CommandResult;
  }[];
};

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/")) return join(homeDir, inputPath.slice(2));
  return inputPath;
}

function readFlagValue(argv: readonly string[], index: number, flag: string): {
  readonly value: string;
  readonly nextIndex: number;
} {
  const arg = argv[index] ?? "";
  const prefix = `${flag}=`;
  if (arg.startsWith(prefix)) {
    const value = arg.slice(prefix.length);
    if (value === "") throw new SchemaError([`${flag} requires a value`]);
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new SchemaError([`${flag} requires a value`]);
  }
  return { value: next, nextIndex: index + 1 };
}

/** Parses CLI flags for `scripts/install.ts`. */
export function parseInstallArgs(
  argv: readonly string[],
  defaults?: { readonly rootDir?: string; readonly homeDir?: string },
): InstallOptions {
  const homeDir = defaults?.homeDir ?? os.homedir();
  let rootDir = defaults?.rootDir ?? resolve(import.meta.dir, "..");
  let targetDir = join(homeDir, ".agents", "skills");
  let includeCore = false;
  let includeAll = false;
  const requestedSkills: string[] = [];
  let copy = false;
  let dryRun = false;
  let doctor = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--core") {
      includeCore = true;
    } else if (arg === "--all") {
      includeAll = true;
    } else if (arg === "--copy") {
      copy = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--skill" || arg.startsWith("--skill=")) {
      const read = readFlagValue(argv, index, "--skill");
      requestedSkills.push(read.value);
      index = read.nextIndex;
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const read = readFlagValue(argv, index, "--target");
      targetDir = resolve(expandHome(read.value, homeDir));
      index = read.nextIndex;
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      const read = readFlagValue(argv, index, "--root");
      rootDir = resolve(read.value);
      index = read.nextIndex;
    } else {
      throw new SchemaError([`unknown argument: ${arg}`]);
    }
  }

  if (!includeAll && !includeCore && requestedSkills.length === 0) {
    includeCore = true;
  }

  return {
    rootDir,
    targetDir,
    includeCore,
    includeAll,
    requestedSkills,
    copy,
    dryRun,
    doctor,
    help,
  };
}

export async function defaultDoctorRunner(pkg: PackageDescriptor): Promise<CommandResult> {
  const proc = Bun.spawn(["bun", "run", "doctor"], {
    cwd: pkg.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function selectSkills(allSkills: readonly SkillDescriptor[], options: InstallOptions): SkillDescriptor[] {
  const byName = new Map<string, SkillDescriptor>();
  for (const skill of allSkills) {
    const existing = byName.get(skill.name);
    if (existing !== undefined) {
      throw new SchemaError([
        `duplicate skill "${skill.name}" in ${existing.relativeDir} and ${skill.relativeDir}`,
      ]);
    }
    byName.set(skill.name, skill);
  }

  const issues: string[] = [];
  const requestedDescriptors: SkillDescriptor[] = [];
  for (const name of options.requestedSkills) {
    const found = byName.get(name);
    if (found === undefined) {
      issues.push(`unknown skill "${name}"`);
      continue;
    }
    if (!isPromotedBucket(found.bucket)) {
      issues.push(`skill "${name}" is in "${found.bucket}" and cannot be installed until promoted`);
      continue;
    }
    requestedDescriptors.push(found);
  }
  if (issues.length > 0) throw new SchemaError(issues);

  const selectedMap = new Map<string, SkillDescriptor>();
  if (options.includeAll) {
    for (const skill of allSkills) {
      if (isPromotedBucket(skill.bucket)) selectedMap.set(skill.name, skill);
    }
  } else {
    if (options.includeCore) {
      for (const skill of allSkills) {
        if (skill.bucket === "core") selectedMap.set(skill.name, skill);
      }
    }
    for (const skill of requestedDescriptors) {
      selectedMap.set(skill.name, skill);
    }
  }

  return [...selectedMap.values()].sort((left, right) => compareStrings(left.name, right.name));
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/** Installs selected promoted skills and optionally runs package doctor checks. */
export async function installSkills(
  options: InstallOptions,
  deps?: {
    readonly doctorRunner?: DoctorRunner;
    readonly writeOut?: (line: string) => void;
    readonly writeErr?: (line: string) => void;
  },
): Promise<InstallResult> {
  const writeOut = deps?.writeOut ?? ((line: string) => console.log(line));
  const writeErr = deps?.writeErr ?? ((line: string) => console.error(line));
  const doctorRunner = deps?.doctorRunner ?? defaultDoctorRunner;

  const allSkills = await discoverSkills(options.rootDir);
  const selected = selectSkills(allSkills, options);
  const actions: InstallAction[] = [];

  if (!options.dryRun && selected.length > 0) {
    await mkdir(options.targetDir, { recursive: true });
  }

  for (const skill of selected) {
    const destination = join(options.targetDir, skill.name);
    const kind = options.copy ? "copy" : "symlink";
    actions.push({
      kind,
      skill: skill.name,
      bucket: skill.bucket,
      source: skill.dir,
      destination,
    });

    if (options.dryRun) {
      const verb = options.copy ? "copy" : "symlink";
      writeOut(`[dry-run] ${verb} ${destination} -> ${skill.dir}`);
      continue;
    }

    if (await pathExists(destination)) {
      await rm(destination, { recursive: true, force: true });
    }
    if (options.copy) {
      await cp(skill.dir, destination, { recursive: true });
      writeOut(`copied ${skill.relativeDir} -> ${destination}`);
    } else {
      await symlink(skill.dir, destination, "dir");
      writeOut(`linked ${destination} -> ${skill.dir}`);
    }
  }

  const doctorResults: { readonly pkg: PackageDescriptor; readonly result: CommandResult }[] = [];
  if (options.doctor) {
    const packages = await discoverPackages(options.rootDir);
    if (packages.length === 0) {
      writeOut("no packages found under packages/.");
    }
    for (const pkg of packages) {
      actions.push({
        kind: "doctor",
        pkg: pkg.name,
        cwd: pkg.dir,
        command: "bun run doctor",
      });
      if (options.dryRun) {
        writeOut(`[dry-run] (cd ${pkg.relativeDir} && bun run doctor)`);
        continue;
      }
      const result = await doctorRunner(pkg);
      doctorResults.push({ pkg, result });
      if (result.stdout.trim() !== "") writeOut(result.stdout.trimEnd());
      if (result.stderr.trim() !== "") writeErr(result.stderr.trimEnd());
    }
  }

  return { installed: selected, actions, doctorResults };
}

function formatUsage(): string {
  return [
    "Usage: bun scripts/install.ts [options]",
    "",
    "Options:",
    "  --core           Install promoted skills in skills/core/ (default)",
    "  --all            Install all promoted skills (skills/core/ and skills/optional/)",
    "  --skill <name>   Install a specific promoted skill (repeatable)",
    "  --target <dir>   Destination directory (default: ~/.agents/skills)",
    "  --copy           Copy skill folders instead of creating symlinks",
    "  --dry-run        Print planned actions without changing files or running doctor",
    "  --doctor         Run bun run doctor in every packages/* directory",
    "  --root <dir>     Override repository root path",
    "  -h, --help       Show this help text",
  ].join("\n");
}

if (import.meta.main) {
  try {
    const options = parseInstallArgs(process.argv.slice(2));
    if (options.help) {
      console.log(formatUsage());
      process.exit(0);
    }
    const result = await installSkills(options);
    const failedDoctors = result.doctorResults.filter((entry) => entry.result.exitCode !== 0);
    if (failedDoctors.length > 0) {
      console.error(
        `doctor check failed for ${failedDoctors.map((entry) => entry.pkg.relativeDir).join(", ")}`,
      );
      process.exit(1);
    }
  } catch (error) {
    if (error instanceof SchemaError) {
      for (const issue of error.issues) console.error(issue);
      process.exit(1);
    }
    throw error;
  }
}

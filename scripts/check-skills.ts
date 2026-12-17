import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  SchemaError,
  SKILL_BUCKETS,
  compareStrings,
  discoverPackages,
  discoverSkills,
  isMissingPathError,
  isRecord,
  isSkillBucket,
  KEBAB_CASE,
  parseRecommendedCatalog,
  parseToolPackageJson,
  parseYamlFrontmatter,
  validateSkillFrontmatter,
  type SkillDescriptor,
} from "./schemas";

export const MAX_SKILL_LINES = 250;
export const MAX_SKILL_SCRIPT_FILES = 3;
export const MAX_SKILL_SCRIPT_LINES = 250;
const FORBIDDEN_IN_SKILLS = new Set(["package.json", "bun.lock", "bun.lockb", "node_modules"]);
const RELEASE_AGE_LINE = /^\s*minimumReleaseAge\s*=\s*604800\s*(?:#.*)?$/m;
const GITKEEP_BUCKETS = new Set<string>(["drafts", "deprecated"]);

/** Checks repository layout rules and returns one message per problem. An empty array means the repository passes. */
export async function checkRepository(rootDir: string): Promise<string[]> {
  const root = resolve(rootDir);
  const errors: string[] = [];
  const rel = (path: string): string => relative(root, path).split(sep).join("/");

  await checkSkillsLayout(root, errors);
  await checkForbiddenFiles(join(root, "skills"), errors, rel);

  const skills = await discoverSkills(root);
  const owners = new Map<string, string>();
  for (const skill of skills) {
    const name = await checkSkill(skill, root, errors, rel);
    if (name === undefined) continue;
    const owner = owners.get(name);
    if (owner === undefined) owners.set(name, skill.relativeDir);
    else errors.push(`${skill.relativeDir}: skill name "${name}" is already used by ${owner}`);
  }

  for (const pkg of await discoverPackages(root)) {
    await checkPackage(pkg.dir, pkg.relativeDir, errors);
  }

  await checkCatalog(root, errors);
  await checkReleaseAge(join(root, "bunfig.toml"), "bunfig.toml", errors);
  return errors;
}

async function checkSkillsLayout(root: string, errors: string[]): Promise<void> {
  const skillsDir = join(root, "skills");
  const entries = await readEntries(skillsDir);
  if (entries === undefined) {
    errors.push("skills/ is missing");
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSkillBucket(entry.name)) {
      errors.push(`skills/${entry.name}: only these buckets are allowed: ${SKILL_BUCKETS.join(", ")}`);
      continue;
    }
    for (const child of (await readEntries(join(skillsDir, entry.name))) ?? []) {
      const path = `skills/${entry.name}/${child.name}`;
      if (child.isDirectory()) {
        if (!KEBAB_CASE.test(child.name)) errors.push(`${path}: skill folder names must be kebab-case`);
      } else if (!(child.name === ".gitkeep" && GITKEEP_BUCKETS.has(entry.name))) {
        errors.push(`${path}: only skill folders belong here`);
      }
    }
  }
}

async function checkForbiddenFiles(dir: string, errors: string[], rel: (path: string) => string): Promise<void> {
  for (const entry of (await readEntries(dir)) ?? []) {
    const path = join(dir, entry.name);
    if (FORBIDDEN_IN_SKILLS.has(entry.name)) {
      errors.push(`${rel(path)}: skills must not contain ${entry.name}; move tooling to packages/<name>/`);
      continue;
    }
    if (entry.isDirectory()) await checkForbiddenFiles(path, errors, rel);
  }
}

async function checkSkill(
  skill: SkillDescriptor,
  root: string,
  errors: string[],
  rel: (path: string) => string,
): Promise<string | undefined> {
  const skillFile = join(skill.dir, "SKILL.md");
  const raw = await readText(skillFile);
  const skillPath = `${skill.relativeDir}/SKILL.md`;
  if (raw === undefined) {
    errors.push(`${skillPath} is missing`);
    return undefined;
  }

  const lineCount = countLines(raw);
  if (lineCount > MAX_SKILL_LINES) {
    errors.push(`${skillPath} has ${lineCount} lines; the limit is ${MAX_SKILL_LINES}`);
  }

  let name: string | undefined;
  try {
    name = validateSkillFrontmatter(parseYamlFrontmatter(raw, skillPath), skill.name, skillPath).name;
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error;
    errors.push(...error.issues);
  }

  const allFiles = (await listFilesRecursive(skill.dir)) ?? [];
  const markdownFiles = allFiles.filter((file) => file.endsWith(".md") && !file.includes(`${sep}node_modules${sep}`));
  for (const file of markdownFiles) {
    const text = file === skillFile ? raw : ((await readText(file)) ?? "");
    for (const target of findRelativeLinks(text)) {
      const problem = await checkLinkTarget(dirname(file), target, root);
      if (problem !== undefined) errors.push(`${rel(file)}: link "${target}" ${problem}`);
    }
  }

  await checkSkillScripts(join(skill.dir, "scripts"), `${skill.relativeDir}/scripts`, errors);
  return name;
}

async function checkSkillScripts(dir: string, path: string, errors: string[]): Promise<void> {
  const files = await listFilesRecursive(dir);
  if (files === undefined) return;

  const tsFiles = files.filter((file) => file.endsWith(".ts"));
  const testFiles = tsFiles.filter((file) => file.endsWith(".test.ts"));
  if (tsFiles.length > MAX_SKILL_SCRIPT_FILES) {
    errors.push(`${path}/ has ${tsFiles.length} .ts files; the limit is ${MAX_SKILL_SCRIPT_FILES}`);
  }
  if (testFiles.length === 0) errors.push(`${path}/ needs at least one *.test.ts file`);

  let sourceLines = 0;
  for (const file of tsFiles) {
    if (file.endsWith(".test.ts")) continue;
    sourceLines += countLines((await readText(file)) ?? "");
  }
  if (sourceLines > MAX_SKILL_SCRIPT_LINES) {
    errors.push(`${path}/ has ${sourceLines} non-test lines; the limit is ${MAX_SKILL_SCRIPT_LINES}`);
  }
}

async function checkPackage(dir: string, path: string, errors: string[]): Promise<void> {
  const packageJson = await readJson(join(dir, "package.json"), `${path}/package.json`, errors);
  if (packageJson !== undefined) {
    try {
      parseToolPackageJson(packageJson.value);
    } catch (error) {
      if (!(error instanceof SchemaError)) throw error;
      errors.push(...error.issues.map((issue) => `${path}/${issue}`));
    }
  }

  if ((await readText(join(dir, "bun.lock"))) === undefined) {
    errors.push(`${path}/bun.lock is missing; run "bun install" in ${path}`);
  }
  await checkReleaseAge(join(dir, "bunfig.toml"), `${path}/bunfig.toml`, errors);

  const tsconfig = await readJson(join(dir, "tsconfig.json"), `${path}/tsconfig.json`, errors);
  if (tsconfig === undefined) return;
  const options = isRecord(tsconfig.value) ? tsconfig.value["compilerOptions"] : undefined;
  for (const flag of ["strict", "noUncheckedIndexedAccess"]) {
    if (!isRecord(options) || options[flag] !== true) {
      errors.push(`${path}/tsconfig.json must set compilerOptions.${flag} to true`);
    }
  }
}

async function checkCatalog(root: string, errors: string[]): Promise<void> {
  const catalog = await readJson(join(root, "catalog", "recommended.json"), "catalog/recommended.json", errors);
  if (catalog === undefined) return;
  try {
    parseRecommendedCatalog(catalog.value);
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error;
    errors.push(...error.issues.map((issue) => `catalog/recommended.json: ${issue}`));
  }
}

async function checkReleaseAge(file: string, path: string, errors: string[]): Promise<void> {
  const text = await readText(file);
  if (text === undefined) errors.push(`${path} is missing`);
  else if (!RELEASE_AGE_LINE.test(text)) errors.push(`${path} must set minimumReleaseAge = 604800`);
}

// ---------------------------------------------------------------------------
// Markdown links
// ---------------------------------------------------------------------------

const INLINE_LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/gm;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** Returns relative link targets outside code fences and inline code, in document order. */
export function findRelativeLinks(markdown: string): string[] {
  const prose = stripInlineCode(stripCodeFences(markdown));
  const targets: string[] = [];
  for (const pattern of [INLINE_LINK, REFERENCE_DEFINITION]) {
    for (const match of prose.matchAll(pattern)) {
      const rawTarget = match[1];
      if (rawTarget === undefined) continue;
      const target = rawTarget.startsWith("<") ? rawTarget.slice(1, -1) : rawTarget;
      if (target === "" || target.startsWith("#") || target.startsWith("//") || URL_SCHEME.test(target)) continue;
      targets.push(target);
    }
  }
  return targets;
}

function stripCodeFences(markdown: string): string {
  const lines = markdown.split("\n");
  let fence: string | undefined;
  return lines
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence === undefined) {
        if (marker === undefined) return line;
        fence = marker;
        return "";
      }
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        fence = undefined;
      }
      return "";
    })
    .join("\n");
}

function stripInlineCode(markdown: string): string {
  return markdown.replace(/(`+)(?:(?!\n\s*\n)[\s\S])*?\1/g, "");
}

async function checkLinkTarget(fromDir: string, target: string, root: string): Promise<string | undefined> {
  if (target.startsWith("/")) return "must be relative, not absolute";
  const pathPart = target.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return "is not valid percent-encoding";
  }
  const resolved = resolve(fromDir, decoded);
  const relToRoot = relative(root, resolved);
  if (relToRoot === ".." || relToRoot.startsWith(`..${sep}`)) {
    return "escapes repository root";
  }
  try {
    await stat(resolved);
    return undefined;
  } catch (error) {
    if (isMissingPathError(error)) return "does not resolve to a file or folder";
    throw error;
  }
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

async function readEntries(dir: string): Promise<Dirent[] | undefined> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.sort((left, right) => compareStrings(left.name, right.name));
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isMissingPathError(error) || (error instanceof Error && "code" in error && error.code === "EISDIR")) {
      return undefined;
    }
    throw error;
  }
}

async function readJson(
  file: string,
  path: string,
  errors: string[],
): Promise<{ readonly value: unknown } | undefined> {
  const text = await readText(file);
  if (text === undefined) {
    errors.push(`${path} is missing`);
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return { value };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    errors.push(`${path} is not valid JSON: ${error.message}`);
    return undefined;
  }
}

async function listFilesRecursive(dir: string): Promise<string[] | undefined> {
  const entries = await readEntries(dir);
  if (entries === undefined) return undefined;
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...((await listFilesRecursive(path)) ?? []));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/** Counts lines the way editors do: a trailing newline does not start another line. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

if (import.meta.main) {
  const rootArgIndex = process.argv.indexOf("--root");
  const rootDir = rootArgIndex === -1 ? resolve(import.meta.dir, "..") : resolve(process.argv[rootArgIndex + 1] ?? ".");
  const errors = await checkRepository(rootDir);
  if (errors.length > 0) {
    console.error(`check-skills found ${errors.length} problem(s):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const skills = await discoverSkills(rootDir);
  const packages = await discoverPackages(rootDir);
  console.log(`check-skills passed: ${skills.length} skills, ${packages.length} packages.`);
}

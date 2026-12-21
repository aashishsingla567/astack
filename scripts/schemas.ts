import { readdir } from "node:fs/promises";
import { join } from "node:path";

export const SKILL_BUCKETS = ["core", "optional", "drafts", "deprecated"] as const;
export type SkillBucket = (typeof SKILL_BUCKETS)[number];

export const PROMOTED_BUCKETS = ["core", "optional"] as const satisfies readonly SkillBucket[];
export type PromotedBucket = (typeof PROMOTED_BUCKETS)[number];

export const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_DESCRIPTION_LENGTH = 300;

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const SEMVER_TAG = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A boundary value failed validation. `issues` lists every problem found. */
export class SchemaError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(issues.join("\n"));
    this.name = "SchemaError";
    this.issues = issues;
  }
}

export function isSkillBucket(value: string): value is SkillBucket {
  return SKILL_BUCKETS.some((bucket) => bucket === value);
}

export function isPromotedBucket(value: SkillBucket): value is PromotedBucket {
  return PROMOTED_BUCKETS.some((bucket) => bucket === value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Code-point order, so results do not depend on the host locale. */
export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// YAML frontmatter
// ---------------------------------------------------------------------------

export type Frontmatter = {
  readonly fields: Readonly<Record<string, string>>;
  readonly body: string;
};

const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const BLOCK_HEADER = /^([>|])(-?)$/;
const PLAIN_FORBIDDEN_START = /^[[\]{}&*!%@`,#|>]|^-(?:\s|$)|^\?(?:\s|$)/;

/**
 * Parses the flat YAML subset that skill frontmatter uses: top-level
 * `key: value` pairs with plain, single-quoted, or double-quoted scalars and
 * `>`, `>-`, `|`, `|-` block scalars.
 */
export function parseYamlFrontmatter(raw: string, filePath: string): Frontmatter {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] !== "---") {
    throw new SchemaError([`${filePath}: frontmatter must start with "---" on line 1`]);
  }
  const closingIndex = lines.findIndex((line, index) => index > 0 && line === "---");
  if (closingIndex === -1) {
    throw new SchemaError([`${filePath}: frontmatter is missing its closing "---" line`]);
  }

  const fields: Record<string, string> = {};
  const issues: string[] = [];
  let index = 1;

  while (index < closingIndex) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    index += 1;

    if (line.trim() === "" || line.startsWith("#")) continue;

    const match = KEY_LINE.exec(line);
    const key = match?.[1];
    if (match === null || key === undefined) {
      issues.push(`${filePath}:${lineNumber}: expected a top-level "key: value" line`);
      continue;
    }
    if (Object.hasOwn(fields, key)) {
      issues.push(`${filePath}:${lineNumber}: duplicate key "${key}"`);
    }

    const rawValue = stripTrailingComment(match[2] ?? "").trim();
    const block = BLOCK_HEADER.exec(rawValue);

    if (block !== null) {
      const blockLines: string[] = [];
      while (index < closingIndex) {
        const next = lines[index] ?? "";
        if (next.trim() !== "" && !/^[ \t]/.test(next)) break;
        blockLines.push(next);
        index += 1;
      }
      fields[key] = parseBlockScalar({
        lines: blockLines,
        folded: block[1] === ">",
        strip: block[2] === "-",
      });
      continue;
    }

    const nextLine = lines[index];
    if (index < closingIndex && nextLine !== undefined && /^[ \t]+\S/.test(nextLine)) {
      issues.push(
        `${filePath}:${index + 1}: nested or multi-line values are not supported for "${key}"; use a block scalar (">" or "|")`,
      );
      while (index < closingIndex && /^[ \t]/.test(lines[index] ?? "")) index += 1;
      continue;
    }

    const parsed = parseInlineScalar(rawValue);
    if (parsed.kind === "error") {
      issues.push(`${filePath}:${lineNumber}: ${parsed.message} in "${key}"`);
      continue;
    }
    fields[key] = parsed.value;
  }

  if (issues.length > 0) throw new SchemaError(issues);
  return { fields, body: lines.slice(closingIndex + 1).join("\n") };
}

function stripTrailingComment(value: string): string {
  if (value.startsWith('"') || value.startsWith("'")) return value;
  const commentStart = value.search(/[ \t]#/);
  return commentStart === -1 ? value : value.slice(0, commentStart);
}

function parseBlockScalar(options: {
  readonly lines: readonly string[];
  readonly folded: boolean;
  readonly strip: boolean;
}): string {
  const contentLines = [...options.lines];
  while (contentLines.length > 0 && (contentLines.at(-1) ?? "").trim() === "") contentLines.pop();

  const indents = contentLines
    .filter((line) => line.trim() !== "")
    .map((line) => line.length - line.trimStart().length);
  const indent = indents.length === 0 ? 0 : Math.min(...indents);
  const dedented = contentLines.map((line) => (line.trim() === "" ? "" : line.slice(indent)));

  const text = options.folded ? foldLines(dedented) : dedented.join("\n");
  if (text === "" || options.strip) return text;
  return `${text}\n`;
}

function foldLines(lines: readonly string[]): string {
  let result = "";
  let previous: "start" | "text" | "blank" = "start";
  for (const line of lines) {
    if (line === "") {
      result += "\n";
      previous = "blank";
      continue;
    }
    if (previous === "text") result += " ";
    result += line;
    previous = "text";
  }
  return result;
}

type ScalarResult =
  | { readonly kind: "ok"; readonly value: string }
  | { readonly kind: "error"; readonly message: string };

function parseInlineScalar(value: string): ScalarResult {
  if (value.startsWith('"')) return parseDoubleQuoted(value);
  if (value.startsWith("'")) return parseSingleQuoted(value);
  if (value.includes(": ") || value.endsWith(":")) {
    return { kind: "error", message: 'unquoted value contains ": "; quote the value' };
  }
  if (PLAIN_FORBIDDEN_START.test(value)) {
    return { kind: "error", message: "unquoted value starts with a reserved YAML indicator; quote the value" };
  }
  return { kind: "ok", value };
}

const DOUBLE_QUOTE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
  "0": "\0",
};

function parseDoubleQuoted(value: string): ScalarResult {
  let result = "";
  for (let position = 1; position < value.length; position += 1) {
    const char = value[position];
    if (char === '"') {
      const rest = value.slice(position + 1).trim();
      if (rest !== "" && !rest.startsWith("#")) {
        return { kind: "error", message: "unexpected text after closing double quote" };
      }
      return { kind: "ok", value: result };
    }
    if (char === "\\") {
      const escaped = DOUBLE_QUOTE_ESCAPES[value[position + 1] ?? ""];
      if (escaped === undefined) {
        return { kind: "error", message: `unsupported escape "\\${value[position + 1] ?? ""}"` };
      }
      result += escaped;
      position += 1;
      continue;
    }
    result += char ?? "";
  }
  return { kind: "error", message: "unterminated double-quoted value" };
}

function parseSingleQuoted(value: string): ScalarResult {
  let result = "";
  for (let position = 1; position < value.length; position += 1) {
    const char = value[position];
    if (char === "'") {
      if (value[position + 1] === "'") {
        result += "'";
        position += 1;
        continue;
      }
      const rest = value.slice(position + 1).trim();
      if (rest !== "" && !rest.startsWith("#")) {
        return { kind: "error", message: "unexpected text after closing single quote" };
      }
      return { kind: "ok", value: result };
    }
    result += char ?? "";
  }
  return { kind: "error", message: "unterminated single-quoted value" };
}

// ---------------------------------------------------------------------------
// Skill frontmatter
// ---------------------------------------------------------------------------

export type SkillFrontmatter = {
  readonly name: string;
  readonly description: string;
};

export function validateSkillFrontmatter(
  frontmatter: Frontmatter,
  expectedDirName: string,
  filePath: string,
): SkillFrontmatter {
  const issues: string[] = [];
  const name = frontmatter.fields["name"];
  const description = frontmatter.fields["description"]?.trim();

  if (name === undefined) {
    issues.push(`${filePath}: frontmatter is missing "name"`);
  } else if (!KEBAB_CASE.test(name)) {
    issues.push(`${filePath}: name "${name}" must be kebab-case`);
  } else if (name !== expectedDirName) {
    issues.push(`${filePath}: name "${name}" must match its folder name "${expectedDirName}"`);
  }

  if (description === undefined || description === "") {
    issues.push(`${filePath}: frontmatter is missing a non-empty "description"`);
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    issues.push(
      `${filePath}: description has ${description.length} characters; the limit is ${MAX_DESCRIPTION_LENGTH}`,
    );
  }

  if (issues.length > 0 || name === undefined || description === undefined) {
    throw new SchemaError(issues);
  }
  return { name, description };
}

// ---------------------------------------------------------------------------
// JSON field readers
// ---------------------------------------------------------------------------

type FieldReader = {
  readonly string: (key: string) => string;
  readonly optionalString: (key: string) => string | undefined;
  readonly stringArray: (key: string) => string[];
};

function fieldReader(record: Record<string, unknown>, path: string, issues: string[]): FieldReader {
  return {
    string(key) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value;
      issues.push(`${path}.${key} must be a non-empty string`);
      return "";
    },
    optionalString(key) {
      const value = record[key];
      if (value === undefined || typeof value === "string") return value;
      issues.push(`${path}.${key} must be a string`);
      return undefined;
    },
    stringArray(key) {
      const value = record[key];
      if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) {
        return value;
      }
      issues.push(`${path}.${key} must be an array of strings`);
      return [];
    },
  };
}

// ---------------------------------------------------------------------------
// catalog/recommended.json
// ---------------------------------------------------------------------------

export type RecommendedCatalogEntry = {
  readonly id: string;
  readonly repo: string;
  readonly ref: string;
  readonly plugin: string;
  readonly skills: readonly string[];
  readonly notes: string;
};

export type RecommendedCatalog = {
  readonly entries: readonly RecommendedCatalogEntry[];
};

export function parseRecommendedCatalog(raw: unknown): RecommendedCatalog {
  const entriesValue: unknown = isRecord(raw) ? raw["entries"] : undefined;
  if (!Array.isArray(entriesValue)) {
    throw new SchemaError(['catalog must be an object with an "entries" array']);
  }
  const issues: string[] = [];
  const seenIds = new Set<string>();
  const entries: RecommendedCatalogEntry[] = [];

  entriesValue.forEach((item: unknown, index) => {
    const path = `entries[${index}]`;
    if (!isRecord(item)) {
      issues.push(`${path} must be an object`);
      return;
    }
    const read = fieldReader(item, path, issues);
    const skills = read.stringArray("skills");
    if (skills.length === 0) {
      issues.push(`${path}.skills must contain at least one skill name`);
    } else if (skills.some((skill) => skill.trim() === "")) {
      issues.push(`${path}.skills must not contain empty strings`);
    }
    const entry: RecommendedCatalogEntry = {
      id: read.string("id"),
      repo: read.string("repo"),
      ref: read.string("ref"),
      plugin: read.string("plugin"),
      skills,
      notes: read.string("notes"),
    };
    if (entry.id !== "" && seenIds.has(entry.id)) issues.push(`${path}.id "${entry.id}" is a duplicate`);
    seenIds.add(entry.id);
    if (entry.repo !== "" && !GITHUB_REPO.test(entry.repo)) {
      issues.push(`${path}.repo "${entry.repo}" must look like "owner/name"`);
    }
    if (entry.ref !== "" && !COMMIT_SHA.test(entry.ref) && !SEMVER_TAG.test(entry.ref)) {
      issues.push(`${path}.ref "${entry.ref}" must be a 40-character commit SHA or a semver tag`);
    }
    entries.push(entry);
  });

  if (issues.length > 0) throw new SchemaError(issues);
  return { entries };
}

// ---------------------------------------------------------------------------
// package.json files
// ---------------------------------------------------------------------------

export type PackageAuthor = {
  readonly name: string;
  readonly url?: string;
};

export type RootPackageJson = {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly license: string;
  readonly author: PackageAuthor;
  readonly homepage?: string;
  readonly repositoryUrl?: string;
  readonly keywords: readonly string[];
};

export function parsePackageVersion(raw: unknown): string {
  if (!isRecord(raw)) throw new SchemaError(["package.json must be an object"]);
  const issues: string[] = [];
  const version = fieldReader(raw, "package.json", issues).string("version");
  if (version !== "" && !SEMVER.test(version)) {
    issues.push(`package.json.version "${version}" must be a semver version`);
  }
  if (issues.length > 0) throw new SchemaError(issues);
  return version;
}

export function normalizeRepositoryUrl(url: string): string {
  return url.replace(/^git\+/, "").replace(/\.git$/, "");
}

export function parseRootPackageJson(raw: unknown): RootPackageJson {
  if (!isRecord(raw)) throw new SchemaError(["package.json must be an object"]);
  const issues: string[] = [];
  const read = fieldReader(raw, "package.json", issues);

  const version = read.string("version");
  if (version !== "" && !SEMVER.test(version)) {
    issues.push(`package.json.version "${version}" must be a semver version`);
  }

  const homepage = read.optionalString("homepage");
  const repositoryUrl = parseRepositoryUrl(raw["repository"], issues);
  const result: RootPackageJson = {
    name: read.string("name"),
    version,
    description: read.string("description"),
    license: read.string("license"),
    author: parseAuthor(raw["author"], issues),
    ...(homepage === undefined ? {} : { homepage }),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    keywords: read.stringArray("keywords"),
  };

  if (issues.length > 0) throw new SchemaError(issues);
  return result;
}

function parseAuthor(value: unknown, issues: string[]): PackageAuthor {
  if (typeof value === "string" && value.trim() !== "") return { name: value };
  if (isRecord(value)) {
    const read = fieldReader(value, "package.json.author", issues);
    const name = read.string("name");
    const url = read.optionalString("url");
    return url === undefined ? { name } : { name, url };
  }
  issues.push("package.json.author must be a string or an object with a name");
  return { name: "" };
}

function parseRepositoryUrl(value: unknown, issues: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.trim() !== "") return value;
  if (isRecord(value)) return fieldReader(value, "package.json.repository", issues).string("url");
  issues.push("package.json.repository must be a URL string or an object with a url");
  return undefined;
}

export const REQUIRED_TOOL_SCRIPTS = ["typecheck", "test", "doctor"] as const;
type RequiredToolScript = (typeof REQUIRED_TOOL_SCRIPTS)[number];

export type ToolPackageJson = {
  readonly name: string;
  readonly scripts: Readonly<Record<RequiredToolScript, string>> & Readonly<Record<string, string>>;
};

export function parseToolPackageJson(raw: unknown): ToolPackageJson {
  if (!isRecord(raw)) throw new SchemaError(["package.json must be an object"]);
  const issues: string[] = [];
  const name = fieldReader(raw, "package.json", issues).string("name");

  const scriptsValue = raw["scripts"];
  const scripts: Record<string, string> = {};
  if (isRecord(scriptsValue)) {
    for (const [scriptName, command] of Object.entries(scriptsValue)) {
      if (typeof command === "string") scripts[scriptName] = command;
      else issues.push(`package.json.scripts.${scriptName} must be a string`);
    }
  } else {
    issues.push("package.json.scripts must be an object");
  }

  const typecheck = scripts["typecheck"];
  const test = scripts["test"];
  const doctor = scripts["doctor"];
  for (const required of REQUIRED_TOOL_SCRIPTS) {
    if (scripts[required] === undefined) issues.push(`package.json.scripts.${required} is required`);
  }

  if (issues.length > 0 || typecheck === undefined || test === undefined || doctor === undefined) {
    throw new SchemaError(issues);
  }
  return { name, scripts: { ...scripts, typecheck, test, doctor } };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export type SkillDescriptor = {
  readonly bucket: SkillBucket;
  readonly name: string;
  /** Absolute path of the skill folder. */
  readonly dir: string;
  /** Repository-relative path with forward slashes, such as `skills/core/commit-message`. */
  readonly relativeDir: string;
};

export type PackageDescriptor = {
  readonly name: string;
  readonly dir: string;
  readonly relativeDir: string;
};

async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareStrings);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Lists skill folders in every bucket, sorted by name and then by bucket order. */
export async function discoverSkills(rootDir: string): Promise<SkillDescriptor[]> {
  const skills: SkillDescriptor[] = [];
  for (const bucket of SKILL_BUCKETS) {
    for (const name of await listDirectories(join(rootDir, "skills", bucket))) {
      skills.push({
        bucket,
        name,
        dir: join(rootDir, "skills", bucket, name),
        relativeDir: `skills/${bucket}/${name}`,
      });
    }
  }
  return skills.sort(
    (left, right) =>
      compareStrings(left.name, right.name) ||
      SKILL_BUCKETS.indexOf(left.bucket) - SKILL_BUCKETS.indexOf(right.bucket),
  );
}

/** Lists folders under `packages/`, sorted by name. */
export async function discoverPackages(rootDir: string): Promise<PackageDescriptor[]> {
  const names = await listDirectories(join(rootDir, "packages"));
  return names.map((name) => ({
    name,
    dir: join(rootDir, "packages", name),
    relativeDir: `packages/${name}`,
  }));
}

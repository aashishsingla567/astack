import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  SchemaError,
  compareStrings,
  discoverPackages,
  discoverSkills,
  isMissingPathError,
  isPromotedBucket,
  normalizeRepositoryUrl,
  parseRecommendedCatalog,
  parseRootPackageJson,
  parseYamlFrontmatter,
  validateSkillFrontmatter,
  type PromotedBucket,
  type RecommendedCatalogEntry,
  type RootPackageJson,
} from "./schemas";

export const MANIFEST_PATHS = [
  ".claude-plugin/marketplace.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  ".antigravity-plugin/plugin.json",
  "docs/skills.md",
] as const;

export type PromotedSkillInfo = {
  readonly bucket: PromotedBucket;
  readonly name: string;
  readonly description: string;
  readonly skillPath: string;
  readonly hasPackage: boolean;
};

export type GeneratedFile = {
  readonly relativePath: string;
  readonly content: string;
};

export type SyncManifestsResult = {
  readonly written: readonly string[];
  readonly missing: readonly string[];
  readonly outOfDate: readonly string[];
  readonly upToDate: readonly string[];
};

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
}

function renderSkillsTable(skills: readonly PromotedSkillInfo[]): string {
  if (skills.length === 0) {
    return "No promoted skills are in this bucket yet.";
  }
  const header = ["| Skill | Description | Backing package |", "| --- | --- | --- |"];
  const rows = skills.map((skill) => {
    const skillLink = `[${skill.name}](../skills/${skill.bucket}/${skill.name}/SKILL.md)`;
    const description = escapeTableCell(skill.description);
    const backingPkg = skill.hasPackage ? `[packages/${skill.name}](../packages/${skill.name})` : "None";
    return `| ${skillLink} | ${description} | ${backingPkg} |`;
  });
  return [...header, ...rows].join("\n");
}

function renderRecommendedSection(entries: readonly RecommendedCatalogEntry[]): string {
  const lines: string[] = [
    "## Recommended external catalog",
    "",
    "Third-party skills are pinned in [catalog/recommended.json](../catalog/recommended.json) instead of copied into `skills/`.",
  ];
  if (entries.length === 0) return lines.join("\n");
  lines.push(
    "",
    "| Pack | Upstream repo | Pinned commit | Recommended skills | Notes |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const entry of entries) {
    const repoLink = `[${entry.repo}](https://github.com/${entry.repo})`;
    const shortRef = entry.ref.length === 40 ? entry.ref.slice(0, 12) : entry.ref;
    const skillsList = entry.skills.map((skill) => `\`${skill}\``).join(", ");
    lines.push(
      `| \`${entry.id}\` | ${repoLink} | \`${shortRef}\` | ${skillsList} | ${escapeTableCell(entry.notes)} |`,
    );
  }
  return lines.join("\n");
}

function renderDocsSkills(
  coreSkills: readonly PromotedSkillInfo[],
  optionalSkills: readonly PromotedSkillInfo[],
  recommendedEntries: readonly RecommendedCatalogEntry[],
): string {
  return [
    "# Skills",
    "",
    "This index lists promoted skills from `skills/core/` and `skills/optional/`. Skills in `skills/drafts/` and `skills/deprecated/` are excluded until promoted.",
    "",
    "## Install",
    "",
    "Install promoted skills globally with the Skills CLI or the local installer script.",
    "",
    "```bash",
    "bunx skills add <owner>/astack -g",
    "bun scripts/install.ts",
    "bun scripts/install.ts --all",
    "bun scripts/install.ts --skill <name>",
    "```",
    "",
    "Replace `<owner>` with the GitHub account or fork that hosts the copy you want to install.",
    "",
    "## Core skills",
    "",
    renderSkillsTable(coreSkills),
    "",
    "## Optional skills",
    "",
    renderSkillsTable(optionalSkills),
    "",
    renderRecommendedSection(recommendedEntries),
    "",
  ].join("\n");
}

async function readRecommendedCatalog(rootDir: string): Promise<readonly RecommendedCatalogEntry[]> {
  const catalogPath = join(rootDir, "catalog", "recommended.json");
  const rawText = await readExistingText(catalogPath);
  if (rawText === undefined) return [];
  const parsed: unknown = JSON.parse(rawText);
  return parseRecommendedCatalog(parsed).entries;
}

async function readRootPackage(rootDir: string): Promise<RootPackageJson> {
  const pkgPath = join(rootDir, "package.json");
  const rawText = await readFile(pkgPath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  return parseRootPackageJson(parsed);
}

async function loadPromotedSkills(rootDir: string): Promise<PromotedSkillInfo[]> {
  const allSkills = await discoverSkills(rootDir);
  const packages = await discoverPackages(rootDir);
  const packageNames = new Set(packages.map((pkg) => pkg.name));

  const promoted: PromotedSkillInfo[] = [];
  for (const skill of allSkills) {
    if (!isPromotedBucket(skill.bucket)) continue;
    const skillFile = join(skill.dir, "SKILL.md");
    const skillRelPath = `${skill.relativeDir}/SKILL.md`;
    const raw = await readFile(skillFile, "utf8");
    const frontmatter = parseYamlFrontmatter(raw, skillRelPath);
    const validated = validateSkillFrontmatter(frontmatter, skill.name, skillRelPath);
    promoted.push({
      bucket: skill.bucket,
      name: validated.name,
      description: validated.description,
      skillPath: `./${skill.relativeDir}`,
      hasPackage: packageNames.has(validated.name),
    });
  }

  return promoted.sort((left, right) => compareStrings(left.name, right.name));
}

/** Builds all manifest and documentation outputs deterministically from disk state. */
export async function buildManifestOutputs(rootDir: string): Promise<GeneratedFile[]> {
  const root = resolve(rootDir);
  const pkg = await readRootPackage(root);
  // JSON.stringify drops undefined fields, so homepage and repository are omitted when the root package does not define them.
  const repository = pkg.repositoryUrl === undefined ? undefined : normalizeRepositoryUrl(pkg.repositoryUrl);
  const promoted = await loadPromotedSkills(root);
  const recommendedEntries = await readRecommendedCatalog(root);

  const coreSkills = promoted.filter((skill) => skill.bucket === "core");
  const optionalSkills = promoted.filter((skill) => skill.bucket === "optional");
  const allSkillPaths = promoted.map((skill) => skill.skillPath);

  const marketplace = {
    $schema: "https://anthropic.com/claude-code/marketplace.schema.json",
    name: pkg.name,
    owner: pkg.author,
    metadata: {
      description: pkg.description,
      version: pkg.version,
    },
    plugins: [
      {
        name: `${pkg.name}-core`,
        source: "./",
        strict: false,
        version: pkg.version,
        description: "Core daily-driver skills from astack.",
        category: "development",
        skills: coreSkills.map((skill) => skill.skillPath),
      },
      {
        name: `${pkg.name}-optional`,
        source: "./",
        strict: false,
        version: pkg.version,
        description: "Optional specialized and tool-backed skills from astack.",
        category: "development",
        skills: optionalSkills.map((skill) => skill.skillPath),
      },
    ],
  };

  const claudePlugin = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    homepage: pkg.homepage,
    repository,
    license: pkg.license,
    keywords: pkg.keywords,
    skills: allSkillPaths,
  };

  const codexPlugin = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    homepage: pkg.homepage,
    repository,
    license: pkg.license,
    keywords: pkg.keywords,
    skills: allSkillPaths,
    interface: {
      displayName: pkg.name,
      shortDescription: "Personal agent skills and isolated Bun TypeScript tools.",
      longDescription: pkg.description,
      developerName: pkg.author.name,
      category: "Developer Tools",
      capabilities: ["Interactive", "Read", "Write"],
      websiteURL: pkg.homepage,
    },
  };

  const cursorPlugin = {
    name: pkg.name,
    displayName: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    homepage: pkg.homepage,
    repository,
    license: pkg.license,
    keywords: pkg.keywords,
    category: "developer-tools",
    skills: allSkillPaths,
  };

  const antigravityPlugin = {
    name: pkg.name,
    displayName: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: pkg.author,
    homepage: pkg.homepage,
    repository,
    license: pkg.license,
    skills: allSkillPaths,
  };

  const docsSkills = renderDocsSkills(coreSkills, optionalSkills, recommendedEntries);

  return [
    { relativePath: ".claude-plugin/marketplace.json", content: formatJson(marketplace) },
    { relativePath: ".claude-plugin/plugin.json", content: formatJson(claudePlugin) },
    { relativePath: ".codex-plugin/plugin.json", content: formatJson(codexPlugin) },
    { relativePath: ".cursor-plugin/plugin.json", content: formatJson(cursorPlugin) },
    { relativePath: ".antigravity-plugin/plugin.json", content: formatJson(antigravityPlugin) },
    { relativePath: "docs/skills.md", content: docsSkills },
  ];
}

async function readExistingText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/** Generates or checks all manifests and `docs/skills.md`. */
export async function syncManifests(options: {
  readonly rootDir: string;
  readonly check?: boolean;
}): Promise<SyncManifestsResult> {
  const root = resolve(options.rootDir);
  const check = options.check ?? false;
  const outputs = await buildManifestOutputs(root);

  const written: string[] = [];
  const missing: string[] = [];
  const outOfDate: string[] = [];
  const upToDate: string[] = [];

  for (const output of outputs) {
    const absPath = join(root, output.relativePath);
    const current = await readExistingText(absPath);

    if (current === output.content) {
      upToDate.push(output.relativePath);
      continue;
    }

    if (check) {
      if (current === undefined) missing.push(output.relativePath);
      else outOfDate.push(output.relativePath);
      continue;
    }

    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, output.content, "utf8");
    written.push(output.relativePath);
  }

  return { written, missing, outOfDate, upToDate };
}

function parseCliArgs(argv: readonly string[]): { readonly rootDir: string; readonly check: boolean } {
  let rootDir = resolve(import.meta.dir, "..");
  let check = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new SchemaError(["--root requires a directory path"]);
      }
      rootDir = resolve(value);
      index += 1;
    } else if (arg !== undefined) {
      throw new SchemaError([`unknown argument: ${arg}`]);
    }
  }

  return { rootDir, check };
}

if (import.meta.main) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const result = await syncManifests(args);
    if (args.check) {
      const driftCount = result.missing.length + result.outOfDate.length;
      if (driftCount > 0) {
        console.error(`sync-manifests --check found ${driftCount} out-of-date or missing file(s):`);
        for (const file of result.missing) console.error(`  - missing: ${file}`);
        for (const file of result.outOfDate) console.error(`  - out of date: ${file}`);
        console.error('Run "bun run sync" to regenerate manifests.');
        process.exit(1);
      }
      console.log(`sync-manifests check passed: ${result.upToDate.length} files up to date.`);
    } else {
      console.log(
        `sync-manifests complete: ${result.written.length} written, ${result.upToDate.length} unchanged.`,
      );
    }
  } catch (error) {
    if (error instanceof SchemaError) {
      for (const issue of error.issues) console.error(issue);
      process.exit(1);
    }
    throw error;
  }
}

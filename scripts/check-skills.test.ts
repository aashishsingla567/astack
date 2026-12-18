import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRepository } from "./check-skills";
import {
  parseRecommendedCatalog,
  parseRootPackageJson,
  parseYamlFrontmatter,
  validateSkillFrontmatter,
} from "./schemas";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astack-check-test-"));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function createValidRepoFixture(): Promise<string> {
  const root = await makeTempDir();

  await writeText(path.join(root, "bunfig.toml"), "[install]\nminimumReleaseAge = 604800\n");
  await writeText(
    path.join(root, "catalog/recommended.json"),
    JSON.stringify(
      {
        entries: [
          {
            id: "sample-pack",
            repo: "owner/repo",
            ref: "v1.2.3",
            plugin: "sample",
            skills: ["alpha"],
            notes: "Sample catalog entry.",
          },
        ],
      },
      null,
      2,
    ),
  );

  await writeText(
    path.join(root, "skills/core/sample-skill/SKILL.md"),
    [
      "---",
      "name: sample-skill",
      "description: >-",
      "  Valid sample skill for testing.",
      "---",
      "",
      "# Sample skill",
      "",
      "Read [examples](references/examples.md#section).",
      "Ignore inline code `[broken](does-not-exist.md)`.",
      "",
      "```markdown",
      "[also-ignored](missing-in-fence.md)",
      "```",
      "",
    ].join("\n"),
  );
  await writeText(
    path.join(root, "skills/core/sample-skill/references/examples.md"),
    "# Examples\n\nBack to [skill](../SKILL.md).\n",
  );
  await writeText(
    path.join(root, "skills/core/sample-skill/scripts/helper.ts"),
    "export function double(n: number): number {\n  return n * 2;\n}\n",
  );
  await writeText(
    path.join(root, "skills/core/sample-skill/scripts/helper.test.ts"),
    'import { expect, test } from "bun:test";\nimport { double } from "./helper";\ntest("double", () => expect(double(2)).toBe(4));\n',
  );

  await mkdir(path.join(root, "skills/optional"), { recursive: true });
  await writeText(path.join(root, "skills/drafts/.gitkeep"), "");
  await writeText(path.join(root, "skills/deprecated/.gitkeep"), "");

  await writeText(
    path.join(root, "packages/sample-tool/package.json"),
    JSON.stringify(
      {
        name: "@astack/sample-tool",
        version: "0.1.0",
        private: true,
        scripts: {
          typecheck: "tsc --noEmit",
          test: "bun test",
          doctor: "bun run src/cli.ts",
        },
      },
      null,
      2,
    ),
  );
  await writeText(path.join(root, "packages/sample-tool/bun.lock"), "{}\n");
  await writeText(
    path.join(root, "packages/sample-tool/bunfig.toml"),
    "[install]\nminimumReleaseAge = 604800\n",
  );
  await writeText(
    path.join(root, "packages/sample-tool/tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noUncheckedIndexedAccess: true,
        },
      },
      null,
      2,
    ),
  );

  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("parseYamlFrontmatter & validateSkillFrontmatter", () => {
  test("parses quoted, unquoted, folded, and literal scalars", () => {
    const raw = [
      "---",
      "name: 'my-skill'",
      'license: "MIT"',
      "homepage: https://example.com",
      "description: >-",
      "  First line",
      "  second line",
      "",
      "  Second paragraph.",
      "notes: |-",
      "  line 1",
      "  line 2",
      "---",
      "",
      "# Body",
    ].join("\n");

    const fm = parseYamlFrontmatter(raw, "SKILL.md");
    expect(fm.fields["name"]).toBe("my-skill");
    expect(fm.fields["license"]).toBe("MIT");
    expect(fm.fields["homepage"]).toBe("https://example.com");
    expect(fm.fields["description"]).toBe("First line second line\nSecond paragraph.");
    expect(fm.fields["notes"]).toBe("line 1\nline 2");

    const validated = validateSkillFrontmatter(fm, "my-skill", "SKILL.md");
    expect(validated.name).toBe("my-skill");
  });

  test("preserves trailing newline on clip block scalars > and |", () => {
    const raw = [
      "---",
      "name: clip-test",
      "description: >",
      "  Folded",
      "  text",
      "literal: |",
      "  a",
      "  b",
      "---",
    ].join("\n");

    const fm = parseYamlFrontmatter(raw, "SKILL.md");
    expect(fm.fields["description"]).toBe("Folded text\n");
    expect(fm.fields["literal"]).toBe("a\nb\n");
  });

  test("rejects duplicate keys and unquoted colon-space in values", () => {
    expect(() =>
      parseYamlFrontmatter("---\nname: one\nname: two\n---\n", "SKILL.md"),
    ).toThrow(/duplicate key "name"/);

    expect(() =>
      parseYamlFrontmatter("---\nname: one\ndescription: invalid: value\n---\n", "SKILL.md"),
    ).toThrow(/unquoted value contains ": "/);
  });

  test("rejects overlong description and mismatched directory name", () => {
    const fm = parseYamlFrontmatter(
      `---\nname: alpha\ndescription: "${"x".repeat(301)}"\n---\n`,
      "SKILL.md",
    );
    expect(() => validateSkillFrontmatter(fm, "alpha", "SKILL.md")).toThrow(/301/);

    const validLength = parseYamlFrontmatter(
      "---\nname: alpha\ndescription: Short description\n---\n",
      "SKILL.md",
    );
    expect(() => validateSkillFrontmatter(validLength, "beta", "SKILL.md")).toThrow(
      /must match its folder name "beta"/,
    );
  });
});

describe("parseRecommendedCatalog & parseRootPackageJson", () => {
  test("rejects unpinned branch ref, duplicate ids, empty skills, and empty notes", () => {
    expect(() =>
      parseRecommendedCatalog({
        entries: [
          {
            id: "a",
            repo: "org/repo",
            ref: "main",
            plugin: "p",
            skills: ["x"],
            notes: "n",
          },
        ],
      }),
    ).toThrow(/40-character commit SHA/);

    expect(() =>
      parseRecommendedCatalog({
        entries: [
          {
            id: "dup",
            repo: "org/one",
            ref: "0123456789abcdef0123456789abcdef01234567",
            plugin: "p1",
            skills: ["x"],
            notes: "n",
          },
          {
            id: "dup",
            repo: "org/two",
            ref: "v1.0.0",
            plugin: "p2",
            skills: ["y"],
            notes: "n",
          },
        ],
      }),
    ).toThrow(/is a duplicate/);

    expect(() =>
      parseRecommendedCatalog({
        entries: [
          {
            id: "empty-fields",
            repo: "org/one",
            ref: "v1.0.0",
            plugin: "p1",
            skills: [],
            notes: "",
          },
        ],
      }),
    ).toThrow(/must contain at least one skill name/);
  });

  test("parses valid root package metadata and rejects missing fields", () => {
    const parsed = parseRootPackageJson({
      name: "astack",
      version: "0.1.0",
      description: "Skills repo",
      license: "MIT",
      author: { name: "Example Author", url: "https://example.com/astack" },
      homepage: "https://example.com/astack",
      repository: { type: "git", url: "https://example.com/astack.git" },
      keywords: ["skills"],
    });
    expect(parsed.version).toBe("0.1.0");
    expect(parsed.author.name).toBe("Example Author");
    expect(parsed.homepage).toBe("https://example.com/astack");
    expect(parsed.repositoryUrl).toBe("https://example.com/astack.git");

    const bare = parseRootPackageJson({
      name: "astack",
      version: "0.1.0",
      description: "Skills repo",
      license: "MIT",
      author: "Example Author",
      keywords: [],
    });
    expect(bare.homepage).toBeUndefined();
    expect(bare.repositoryUrl).toBeUndefined();

    expect(() => parseRootPackageJson({ name: "astack", version: "bad" })).toThrow(/semver/);
  });
});

describe("checkRepository", () => {
  test("passes on a valid repository fixture", async () => {
    const root = await createValidRepoFixture();
    const errors = await checkRepository(root);
    expect(errors).toEqual([]);
  });

  test("catches disallowed buckets, stray files, and duplicate skill names", async () => {
    const root = await createValidRepoFixture();
    await mkdir(path.join(root, "skills/experimental"), { recursive: true });
    await writeText(path.join(root, "skills/core/.gitkeep"), "");
    await writeText(
      path.join(root, "skills/optional/sample-skill/SKILL.md"),
      "---\nname: sample-skill\ndescription: Duplicate skill.\n---\n",
    );

    const errors = await checkRepository(root);
    expect(errors.some((e) => e.includes("skills/experimental"))).toBe(true);
    expect(errors.some((e) => e.includes("skills/core/.gitkeep"))).toBe(true);
    expect(errors.some((e) => e.includes('skill name "sample-skill" is already used'))).toBe(true);
  });

  test("catches overlong SKILL.md, broken links, escaping links, and forbidden files inside skills/", async () => {
    const root = await createValidRepoFixture();
    const longLines = [
      "---",
      "name: sample-skill",
      "description: Valid description.",
      "---",
      ...Array.from({ length: 248 }, (_, i) => `Line ${i + 1}`),
    ].join("\n");
    await writeText(path.join(root, "skills/core/sample-skill/SKILL.md"), longLines);
    await writeText(
      path.join(root, "skills/core/sample-skill/references/examples.md"),
      "Broken link [missing](./nope.md) and [outside](../../../../../outside.md)\n",
    );
    await writeText(path.join(root, "skills/core/sample-skill/package.json"), "{}");

    const errors = await checkRepository(root);
    expect(errors.some((e) => e.includes("252 lines; the limit is 250"))).toBe(true);
    expect(errors.some((e) => e.includes('link "./nope.md" does not resolve'))).toBe(true);
    expect(errors.some((e) => e.includes("escapes repository root"))).toBe(true);
    expect(errors.some((e) => e.includes("package.json"))).toBe(true);
  });

  test("enforces scripts/ file count, non-test line limit, and test requirement", async () => {
    const root = await createValidRepoFixture();
    await rm(path.join(root, "skills/core/sample-skill/scripts/helper.test.ts"));
    await writeText(
      path.join(root, "skills/core/sample-skill/scripts/a.ts"),
      Array.from({ length: 251 }, () => "export const x = 1;").join("\n"),
    );
    await writeText(path.join(root, "skills/core/sample-skill/scripts/b.ts"), "export const b = 1;");
    await writeText(path.join(root, "skills/core/sample-skill/scripts/c.ts"), "export const c = 1;");

    const errors = await checkRepository(root);
    expect(errors.some((e) => e.includes("4 .ts files; the limit is 3"))).toBe(true);
    expect(errors.some((e) => e.includes("needs at least one *.test.ts file"))).toBe(true);
    expect(errors.some((e) => e.includes("256 non-test lines; the limit is 250"))).toBe(true);
  });

  test("catches broken package and root bunfig rules", async () => {
    const root = await createValidRepoFixture();
    await writeText(path.join(root, "bunfig.toml"), "[install]\nminimumReleaseAge = 60\n");
    await rm(path.join(root, "packages/sample-tool/bun.lock"));
    await writeText(
      path.join(root, "packages/sample-tool/tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: false } }),
    );
    await writeText(
      path.join(root, "packages/sample-tool/package.json"),
      JSON.stringify({
        name: "@astack/sample-tool",
        version: "0.1.0",
        scripts: { typecheck: "tsc --noEmit", test: "bun test" },
      }),
    );

    const errors = await checkRepository(root);
    expect(errors.some((e) => e.includes("bunfig.toml must set minimumReleaseAge = 604800"))).toBe(
      true,
    );
    expect(errors.some((e) => e.includes("packages/sample-tool/bun.lock is missing"))).toBe(true);
    expect(errors.some((e) => e.includes("noUncheckedIndexedAccess"))).toBe(true);
    expect(errors.some((e) => e.includes("scripts.doctor"))).toBe(true);
  });
});

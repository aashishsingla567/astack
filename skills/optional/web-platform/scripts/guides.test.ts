// Keeps the web-platform guides tied to the code they point at: every guide
// has the required frontmatter and sections, every relative link resolves, and
// SKILL.md lists exactly the guides on disk. When run inside the frontend repo
// (where ../../../lib/src/javascript exists), it also checks every `owners`
// path and backticked workspace path against that workspace.
//
// Run: bun test ./skills/optional/web-platform/scripts
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GUIDES_DIR = join(SKILL_DIR, "guides");
const FRONTEND_ROOT = resolve(SKILL_DIR, "../../../lib/src/javascript");
const REQUIRED_KEYS = ["name", "description", "inspired-by", "owners"] as const;
const REQUIRED_SECTIONS = ["## When", "## Checks"] as const;

const read = (filePath: string): string => readFileSync(filePath, "utf8");

/** A frontmatter value: a scalar, or a list (also folded `>` / `>-` text, line by line). */
type Frontmatter = Record<string, string | string[]>;

function frontmatterLines(text: string): string[] {
  const lines = text.split("\n");
  expect(lines[0]).toBe("---");
  const end = lines.indexOf("---", 1);
  expect(end).toBeGreaterThan(0);
  return lines.slice(1, end);
}

// A YAML subset: `key: value`, `key: >` / `>-` folded text, and `key:` with `  - item` lists.
function parseFrontmatter(text: string): Frontmatter {
  const data: Frontmatter = {};
  let list: string[] | undefined;
  for (const line of frontmatterLines(text)) {
    const item = line.match(/^\s+-\s+(.+)$/);
    const pair = line.match(/^([\w-]+):\s*(.*)$/);
    if (pair?.[1] !== undefined) {
      const value = pair[2] ?? "";
      list = value === "" || value === ">" || value === ">-" ? [] : undefined;
      data[pair[1]] = list ?? value;
    } else if (item?.[1] !== undefined && list) {
      list.push(item[1].replace(/^"|"$/g, ""));
    } else if (list && line.trim()) {
      list.push(line.trim());
    }
  }
  return data;
}

/** A list value of the frontmatter; empty when the key is missing or a scalar. */
const listOf = (meta: Frontmatter, key: string): string[] => {
  const value = meta[key];
  return Array.isArray(value) ? value : [];
};

// A path under lib/src/javascript, or null when it escapes the workspace.
function frontendPath(relativePath: string): string | null {
  const resolvedPath = resolve(FRONTEND_ROOT, relativePath);
  return resolvedPath.startsWith(FRONTEND_ROOT + sep) ? resolvedPath : null;
}

// Backticked workspace paths in the body, skipping globs and placeholders.
function namedPaths(text: string): string[] {
  return [...text.matchAll(/`((?:apps|libs|scripts|tooling|docs)\/[^`\s]+)`/g)]
    .map((match) => (match[1] ?? "").replace(/\/$/, ""))
    .filter((entry) => !/[*{}<>]/.test(entry));
}

function assertPathsExist(label: string, paths: string[]): void {
  for (const entry of paths) {
    const resolved = frontendPath(entry);
    expect(resolved, `${label}: ${entry} is outside lib/src/javascript`).not.toBeNull();
    if (resolved !== null) {
      expect(existsSync(resolved), `${label}: ${entry} is gone`).toBe(true);
    }
  }
}

function relativeLinks(text: string): string[] {
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => (match[1] ?? "").split("#")[0] ?? "")
    .filter((target) => target.length > 0 && !/^[a-z]+:/i.test(target));
}

const guideFiles = readdirSync(GUIDES_DIR).filter((file) => file.endsWith(".md"));
const guides = guideFiles.map((file) => {
  const guidePath = join(GUIDES_DIR, file);
  const text = read(guidePath);
  return { file, path: guidePath, text, meta: parseFrontmatter(text) };
});
const skillText = read(join(SKILL_DIR, "SKILL.md"));

describe("SKILL.md", () => {
  test("is named after its folder and has a description", () => {
    const meta = parseFrontmatter(skillText);
    expect(meta.name).toBe("web-platform");
    expect(meta.description?.length ?? 0, "SKILL.md: missing description").toBeGreaterThan(0);
  });

  if (existsSync(FRONTEND_ROOT)) {
    test("every path it names exists in lib/src/javascript", () => {
      assertPathsExist("SKILL.md", namedPaths(skillText));
    });
  }

  test("lists exactly the guides on disk", () => {
    const listed = new Set(
      relativeLinks(skillText)
        .filter((link) => link.startsWith("guides/"))
        .map((link) => link.slice("guides/".length)),
    );
    expect([...listed].sort()).toEqual([...guideFiles].sort());
  });

  test("relative links resolve", () => {
    for (const link of relativeLinks(skillText)) {
      expect(existsSync(join(SKILL_DIR, link)), `SKILL.md -> ${link}`).toBe(true);
    }
  });
});

describe("guides", () => {
  test("there is at least one guide", () => {
    expect(guides.length).toBeGreaterThan(0);
  });

  for (const guide of guides) {
    describe(guide.file, () => {
      test("has the required frontmatter", () => {
        for (const key of REQUIRED_KEYS) {
          const value = guide.meta[key];
          expect(value?.length ?? 0, `${guide.file}: missing ${key}`).toBeGreaterThan(0);
        }
        expect(`${String(guide.meta.name ?? "")}.md`).toBe(guide.file);
      });

      test("has the required sections", () => {
        for (const heading of REQUIRED_SECTIONS) {
          expect(guide.text, `${guide.file}: ${heading}`).toMatch(new RegExp(`^${heading}$`, "m"));
        }
      });

      if (existsSync(FRONTEND_ROOT)) {
        test("every owners path exists in lib/src/javascript", () => {
          assertPathsExist(guide.file, listOf(guide.meta, "owners"));
        });

        test("every path it names exists in lib/src/javascript", () => {
          assertPathsExist(guide.file, namedPaths(guide.text));
        });
      }

      test("relative links resolve", () => {
        for (const link of relativeLinks(guide.text)) {
          expect(existsSync(join(GUIDES_DIR, link)), `${guide.file} -> ${link}`).toBe(true);
        }
      });
    });
  }
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "./schemas";
import { MANIFEST_PATHS, syncManifests } from "./sync-manifests";
import { syncVersions } from "./sync-versions";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astack-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function writeSkill(root: string, bucket: string, name: string, description: string): Promise<void> {
  await writeText(
    path.join(root, "skills", bucket, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
}

async function createSyncFixture(options?: { readonly includeOptional?: boolean }): Promise<string> {
  const root = await makeTempDir();
  await writeText(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "astack",
        version: "0.2.0",
        description: "Personal agent skills and isolated tools.",
        license: "MIT",
        author: { name: "Example Author", url: "https://example.com/astack" },
        homepage: "https://example.com/astack",
        repository: { type: "git", url: "https://example.com/astack.git" },
        keywords: ["agent-skills", "bun"],
      },
      null,
      2,
    ),
  );

  await writeSkill(root, "core", "zeta-skill", "Second core skill alphabetically.");
  await writeSkill(root, "core", "alpha-skill", "First core skill alphabetically.");
  await writeSkill(root, "drafts", "wip-skill", "Draft skill that must stay excluded.");
  await writeSkill(root, "deprecated", "old-skill", "Deprecated skill that must stay excluded.");

  if (options?.includeOptional ?? true) {
    await writeSkill(root, "optional", "repo-doctor", "Check local tools.");
    await writeText(
      path.join(root, "packages/repo-doctor/package.json"),
      JSON.stringify({ name: "@astack/repo-doctor", scripts: { typecheck: "t", test: "t", doctor: "d" } }),
    );
  } else {
    await mkdir(path.join(root, "skills/optional"), { recursive: true });
  }

  return root;
}

function readJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error("expected JSON object");
  return parsed;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("syncManifests", () => {
  test("generates deterministic manifests excluding drafts and deprecated", async () => {
    const root = await createSyncFixture();
    const result = await syncManifests({ rootDir: root });
    expect(result.written).toEqual([...MANIFEST_PATHS]);

    const marketplaceText = await readFile(path.join(root, ".claude-plugin/marketplace.json"), "utf8");
    expect(marketplaceText.endsWith("\n")).toBe(true);
    const marketplace = readJsonRecord(marketplaceText);
    const plugins = marketplace["plugins"];
    expect(Array.isArray(plugins)).toBe(true);
    if (!Array.isArray(plugins)) return;

    expect(plugins).toEqual([
      {
        name: "astack-core",
        source: "./",
        strict: false,
        version: "0.2.0",
        description: "Core daily-driver skills from astack.",
        category: "development",
        skills: ["./skills/core/alpha-skill", "./skills/core/zeta-skill"],
      },
      {
        name: "astack-optional",
        source: "./",
        strict: false,
        version: "0.2.0",
        description: "Optional specialized and tool-backed skills from astack.",
        category: "development",
        skills: ["./skills/optional/repo-doctor"],
      },
    ]);

    const expectedSkills = [
      "./skills/core/alpha-skill",
      "./skills/optional/repo-doctor",
      "./skills/core/zeta-skill",
    ];
    for (const pluginFile of [
      ".claude-plugin/plugin.json",
      ".codex-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      ".antigravity-plugin/plugin.json",
    ]) {
      const content = await readFile(path.join(root, pluginFile), "utf8");
      expect(content.endsWith("\n")).toBe(true);
      const doc = readJsonRecord(content);
      expect(doc["skills"]).toEqual(expectedSkills);
      expect(doc["version"]).toBe("0.2.0");
      expect(doc["repository"]).toBe("https://example.com/astack");
      expect(doc["homepage"]).toBe("https://example.com/astack");
      expect(content).not.toContain("wip-skill");
      expect(content).not.toContain("old-skill");
    }

    const codex = readJsonRecord(await readFile(path.join(root, ".codex-plugin/plugin.json"), "utf8"));
    expect(isRecord(codex["interface"])).toBe(true);

    const cursor = readJsonRecord(await readFile(path.join(root, ".cursor-plugin/plugin.json"), "utf8"));
    expect(cursor["displayName"]).toBe("astack");
    expect(cursor["category"]).toBe("developer-tools");

    const antigravity = readJsonRecord(
      await readFile(path.join(root, ".antigravity-plugin/plugin.json"), "utf8"),
    );
    expect(antigravity["displayName"]).toBe("astack");

    const docs = await readFile(path.join(root, "docs/skills.md"), "utf8");
    expect(docs).toContain("[alpha-skill](../skills/core/alpha-skill/SKILL.md)");
    expect(docs).toContain("[repo-doctor](../skills/optional/repo-doctor/SKILL.md)");
    expect(docs).toContain("[packages/repo-doctor](../packages/repo-doctor)");
    expect(docs).toContain("[catalog/recommended.json](../catalog/recommended.json)");
    expect(docs.indexOf("alpha-skill")).toBeLessThan(docs.indexOf("zeta-skill"));
    expect(docs).not.toContain("wip-skill");
    expect(docs).not.toContain("old-skill");
  });

  test("omits homepage and repository the root package does not define", async () => {
    const root = await createSyncFixture();
    const pkgPath = path.join(root, "package.json");
    const pkg = readJsonRecord(await readFile(pkgPath, "utf8"));
    delete pkg["homepage"];
    delete pkg["repository"];
    await writeText(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    await syncManifests({ rootDir: root });

    for (const pluginFile of [
      ".claude-plugin/plugin.json",
      ".codex-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      ".antigravity-plugin/plugin.json",
    ]) {
      const content = await readFile(path.join(root, pluginFile), "utf8");
      expect(content).not.toContain("homepage");
      expect(content).not.toContain("repository");
      expect(content).not.toContain("websiteURL");
    }

    const docs = await readFile(path.join(root, "docs/skills.md"), "utf8");
    expect(docs).toContain("bunx skills add <owner>/astack -g");
    expect(docs).toContain("Replace `<owner>` with the GitHub account or fork that hosts the copy");
  });

  test("handles an empty promoted bucket cleanly", async () => {
    const root = await createSyncFixture({ includeOptional: false });
    await syncManifests({ rootDir: root });

    const marketplace = readJsonRecord(
      await readFile(path.join(root, ".claude-plugin/marketplace.json"), "utf8"),
    );
    const plugins = marketplace["plugins"];
    expect(Array.isArray(plugins)).toBe(true);
    if (!Array.isArray(plugins)) return;
    const optionalEntry = plugins[1];
    expect(isRecord(optionalEntry)).toBe(true);
    if (isRecord(optionalEntry)) {
      expect(optionalEntry["name"]).toBe("astack-optional");
      expect(optionalEntry["skills"]).toEqual([]);
    }

    const docs = await readFile(path.join(root, "docs/skills.md"), "utf8");
    expect(docs).toContain("No promoted skills are in this bucket yet.");
  });

  test("renders pinned entries from catalog/recommended.json when present", async () => {
    const root = await createSyncFixture();
    await writeText(
      path.join(root, "catalog/recommended.json"),
      JSON.stringify(
        {
          entries: [
            {
              id: "pstack",
              repo: "cursor/plugins",
              ref: "65f7ce609b20660d4aee5dd5bd748df433459a0c",
              plugin: "pstack",
              skills: ["poteto-mode"],
              notes: "Rigorous workflow pack.",
            },
          ],
        },
        null,
        2,
      ),
    );
    await syncManifests({ rootDir: root });
    const docs = await readFile(path.join(root, "docs/skills.md"), "utf8");
    expect(docs).toContain("[cursor/plugins](https://github.com/cursor/plugins)");
    expect(docs).toContain("`65f7ce609b20`");
    expect(docs).toContain("`poteto-mode`");
  });

  test("detects missing and drifted files in --check mode without writing", async () => {
    const root = await createSyncFixture();

    const missingCheck = await syncManifests({ rootDir: root, check: true });
    expect(missingCheck.missing).toEqual([...MANIFEST_PATHS]);
    expect(missingCheck.written).toEqual([]);

    await syncManifests({ rootDir: root });
    const cleanCheck = await syncManifests({ rootDir: root, check: true });
    expect(cleanCheck.missing).toEqual([]);
    expect(cleanCheck.outOfDate).toEqual([]);
    expect(cleanCheck.upToDate).toEqual([...MANIFEST_PATHS]);

    await writeText(path.join(root, ".cursor-plugin/plugin.json"), '{"name":"stale"}\n');
    const driftCheck = await syncManifests({ rootDir: root, check: true });
    expect(driftCheck.outOfDate).toEqual([".cursor-plugin/plugin.json"]);
    expect(await readFile(path.join(root, ".cursor-plugin/plugin.json"), "utf8")).toBe('{"name":"stale"}\n');
  });
});

describe("syncVersions", () => {
  test("updates all plugin manifests and detects version drift in --check mode", async () => {
    const root = await createSyncFixture();
    await syncManifests({ rootDir: root });

    const pkgPath = path.join(root, "package.json");
    const pkg = readJsonRecord(await readFile(pkgPath, "utf8"));
    await writeText(pkgPath, `${JSON.stringify({ ...pkg, version: "0.3.0" }, null, 2)}\n`);

    const drift = await syncVersions({ rootDir: root, check: true });
    expect(drift.updated).toEqual([]);
    expect(drift.issues.length).toBeGreaterThanOrEqual(6);

    const updated = await syncVersions({ rootDir: root });
    expect(updated.issues).toEqual([]);
    expect(updated.updated.length).toBe(5);

    const after = await syncVersions({ rootDir: root, check: true });
    expect(after.issues).toEqual([]);
    expect(after.upToDate.length).toBe(5);

    const marketplace = readJsonRecord(
      await readFile(path.join(root, ".claude-plugin/marketplace.json"), "utf8"),
    );
    expect(isRecord(marketplace["metadata"]) ? marketplace["metadata"]["version"] : undefined).toBe("0.3.0");
    const plugins = marketplace["plugins"];
    if (Array.isArray(plugins)) {
      for (const item of plugins) {
        expect(isRecord(item) ? item["version"] : undefined).toBe("0.3.0");
      }
    }
  });
});

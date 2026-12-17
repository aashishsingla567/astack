import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installSkills, parseInstallArgs } from "./install";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "astack-install-test-"));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function createInstallFixture(): Promise<{ readonly root: string; readonly target: string }> {
  const root = await makeTempDir();
  const target = await makeTempDir();

  await writeText(
    path.join(root, "skills/core/commit-message/SKILL.md"),
    "---\nname: commit-message\ndescription: Write commit messages.\n---\n",
  );
  await writeText(
    path.join(root, "skills/core/commit-message/references/examples.md"),
    "# Examples\n",
  );
  await writeText(
    path.join(root, "skills/optional/repo-doctor/SKILL.md"),
    "---\nname: repo-doctor\ndescription: Run repo doctor.\n---\n",
  );
  await writeText(
    path.join(root, "skills/drafts/wip-skill/SKILL.md"),
    "---\nname: wip-skill\ndescription: Draft skill.\n---\n",
  );
  await writeText(
    path.join(root, "skills/deprecated/old-skill/SKILL.md"),
    "---\nname: old-skill\ndescription: Old skill.\n---\n",
  );
  await writeText(
    path.join(root, "packages/repo-doctor/package.json"),
    JSON.stringify({ name: "@astack/repo-doctor", scripts: { typecheck: "t", test: "t", doctor: "d" } }),
  );
  await writeText(path.join(target, "unrelated-skill/SKILL.md"), "keep me untouched");

  return { root, target };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe("parseInstallArgs", () => {
  test("defaults to --core and ~/.agents/skills", () => {
    const opts = parseInstallArgs([], { rootDir: "/repo", homeDir: "/home/tester" });
    expect(opts.includeCore).toBe(true);
    expect(opts.includeAll).toBe(false);
    expect(opts.targetDir).toBe("/home/tester/.agents/skills");
  });

  test("parses repeatable --skill, --target, --copy, --dry-run, and --doctor", () => {
    const opts = parseInstallArgs(
      ["--skill", "commit-message", "--skill=repo-doctor", "--target", "~/custom", "--copy", "--dry-run", "--doctor"],
      { rootDir: "/repo", homeDir: "/home/tester" },
    );
    expect(opts.includeCore).toBe(false);
    expect(opts.requestedSkills).toEqual(["commit-message", "repo-doctor"]);
    expect(opts.targetDir).toBe("/home/tester/custom");
    expect(opts.copy).toBe(true);
    expect(opts.dryRun).toBe(true);
    expect(opts.doctor).toBe(true);
  });
});

describe("installSkills", () => {
  test("symlinks core skills by default without touching unrelated skills", async () => {
    const { root, target } = await createInstallFixture();
    const logs: string[] = [];
    const options = parseInstallArgs(["--target", target, "--root", root]);

    const result = await installSkills(options, { writeOut: (line) => logs.push(line) });
    expect(result.installed.map((skill) => skill.name)).toEqual(["commit-message"]);

    const linkedPath = path.join(target, "commit-message");
    const stats = await lstat(linkedPath);
    expect(stats.isSymbolicLink()).toBe(true);
    expect(await readlink(linkedPath)).toBe(path.join(root, "skills/core/commit-message"));

    expect(await readFile(path.join(target, "unrelated-skill/SKILL.md"), "utf8")).toBe("keep me untouched");
    const entries = await readdir(target);
    expect(entries.sort()).toEqual(["commit-message", "unrelated-skill"]);
  });

  test("copies all promoted skills with --all --copy and leaves drafts/deprecated out", async () => {
    const { root, target } = await createInstallFixture();
    const options = parseInstallArgs(["--all", "--copy", "--target", target, "--root", root]);

    const result = await installSkills(options, { writeOut: () => {} });
    expect(result.installed.map((skill) => skill.name)).toEqual(["commit-message", "repo-doctor"]);

    const copiedStats = await lstat(path.join(target, "repo-doctor"));
    expect(copiedStats.isSymbolicLink()).toBe(false);
    expect(copiedStats.isDirectory()).toBe(true);

    const entries = await readdir(target);
    expect(entries.sort()).toEqual(["commit-message", "repo-doctor", "unrelated-skill"]);
  });

  test("rejects unknown, draft, and deprecated skills", async () => {
    const { root, target } = await createInstallFixture();

    await expect(
      installSkills(parseInstallArgs(["--skill", "missing", "--target", target, "--root", root]), {
        writeOut: () => {},
      }),
    ).rejects.toThrow(/unknown skill "missing"/);

    await expect(
      installSkills(parseInstallArgs(["--skill", "wip-skill", "--target", target, "--root", root]), {
        writeOut: () => {},
      }),
    ).rejects.toThrow(/is in "drafts"/);

    await expect(
      installSkills(parseInstallArgs(["--skill", "old-skill", "--target", target, "--root", root]), {
        writeOut: () => {},
      }),
    ).rejects.toThrow(/is in "deprecated"/);
  });

  test("handles --dry-run and --doctor without writing or executing commands", async () => {
    const { root, target } = await createInstallFixture();
    const logs: string[] = [];
    let doctorCalls = 0;

    const dryOptions = parseInstallArgs(["--all", "--dry-run", "--doctor", "--target", target, "--root", root]);
    const dryResult = await installSkills(dryOptions, {
      writeOut: (line) => logs.push(line),
      doctorRunner: async () => {
        doctorCalls += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(doctorCalls).toBe(0);
    expect(dryResult.actions.some((action) => action.kind === "doctor")).toBe(true);
    expect(logs.some((line) => line.includes("[dry-run] symlink"))).toBe(true);
    expect(logs.some((line) => line.includes("bun run doctor"))).toBe(true);
    expect(await readdir(target)).toEqual(["unrelated-skill"]);

    const realOptions = parseInstallArgs(["--doctor", "--target", target, "--root", root]);
    const realResult = await installSkills(realOptions, {
      writeOut: () => {},
      writeErr: () => {},
      doctorRunner: async (pkg) => {
        doctorCalls += 1;
        expect(pkg.name).toBe("repo-doctor");
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
    });

    expect(doctorCalls).toBe(1);
    expect(realResult.doctorResults.length).toBe(1);
    expect(realResult.doctorResults[0]?.result.exitCode).toBe(0);
  });
});

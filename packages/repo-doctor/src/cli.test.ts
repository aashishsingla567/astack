import { describe, expect, test } from "bun:test";
import {
  compareSemver,
  executeCli,
  parseSemver,
  runDoctor,
  type CommandRunner,
} from "./cli";

function makeRunner(
  responses: Readonly<Record<string, Awaited<ReturnType<CommandRunner>>>>,
): CommandRunner {
  return async (command) => {
    const match = responses[command];
    if (match === undefined) {
      return { kind: "spawn-error", message: `ENOENT: ${command} not found` };
    }
    return match;
  };
}

describe("parseSemver & compareSemver", () => {
  test("extracts versions from bun, git, and gh output", () => {
    expect(parseSemver("1.4.3\n")?.raw).toBe("1.4.3");
    expect(parseSemver("git version 2.56.0\n")?.raw).toBe("2.56.0");
    expect(parseSemver("gh version 2.102.0 (2026-09-30)\n")?.raw).toBe("2.102.0");
    expect(parseSemver("no version here")).toBeUndefined();

    const low = parseSemver("1.1.9");
    const high = parseSemver("1.2.0");
    expect(low).toBeDefined();
    expect(high).toBeDefined();
    if (low !== undefined && high !== undefined) {
      expect(compareSemver(low, high)).toBeLessThan(0);
      expect(compareSemver(high, high)).toBe(0);
    }
  });
});

describe("runDoctor & executeCli", () => {
  test("passes when bun, git, and gh meet minimum versions", async () => {
    const runner = makeRunner({
      bun: { kind: "exited", exitCode: 0, stdout: "1.4.3\n", stderr: "" },
      git: { kind: "exited", exitCode: 0, stdout: "git version 2.56.0\n", stderr: "" },
      gh: {
        kind: "exited",
        exitCode: 0,
        stdout: "gh version 2.102.0 (2026-09-30)\nhttps://github.com/cli/cli/releases/tag/v2.102.0\n",
        stderr: "",
      },
    });

    const report = await runDoctor({ runner });
    expect(report.ok).toBe(true);
    expect(report.checks).toEqual([
      { kind: "ok", tool: "bun", version: "1.4.3", minimumVersion: "1.2.0" },
      { kind: "ok", tool: "git", version: "2.56.0", minimumVersion: "2.30.0" },
      { kind: "ok", tool: "gh", version: "2.102.0", minimumVersion: "2.0.0" },
    ]);

    let jsonOut = "";
    const jsonExit = await executeCli(["--json"], {
      runner,
      writeOut: (text) => {
        jsonOut += text;
      },
      writeErr: () => {},
    });
    expect(jsonExit).toBe(0);
    const parsed: unknown = JSON.parse(jsonOut);
    expect(parsed).toEqual({
      ok: true,
      checks: [
        { tool: "bun", ok: true, status: "ok", version: "1.4.3", minimumVersion: "1.2.0" },
        { tool: "git", ok: true, status: "ok", version: "2.56.0", minimumVersion: "2.30.0" },
        { tool: "gh", ok: true, status: "ok", version: "2.102.0", minimumVersion: "2.0.0" },
      ],
    });
  });

  test("fails cleanly when a binary is missing, outdated, or returns an error", async () => {
    const runner = makeRunner({
      bun: { kind: "exited", exitCode: 0, stdout: "1.0.5\n", stderr: "" },
      git: { kind: "exited", exitCode: 2, stdout: "", stderr: "unexpected git failure" },
    });

    let humanOut = "";
    const exitCode = await executeCli([], {
      runner,
      writeOut: (text) => {
        humanOut += text;
      },
      writeErr: () => {},
    });

    expect(exitCode).toBe(1);
    expect(humanOut).toContain("[fail] bun 1.0.5 (requires >= 1.2.0)");
    expect(humanOut).toContain("[fail] git error (requires >= 2.30.0): unexpected git failure");
    expect(humanOut).toContain("[fail] gh missing (requires >= 2.0.0)");
    expect(humanOut).toContain("repo-doctor failed.");
  });

  test("reports unparseable version output and rejects unknown flags", async () => {
    const runner = makeRunner({
      bun: { kind: "exited", exitCode: 0, stdout: "unknown", stderr: "" },
      git: { kind: "exited", exitCode: 0, stdout: "git version 2.56.0\n", stderr: "" },
      gh: { kind: "exited", exitCode: 0, stdout: "gh version 2.102.0\n", stderr: "" },
    });

    let out = "";
    const badVersionExit = await executeCli(["--json"], {
      runner,
      writeOut: (text) => {
        out += text;
      },
      writeErr: () => {},
    });
    expect(badVersionExit).toBe(1);
    expect(out).toContain('"status": "error"');

    let errOut = "";
    const badFlagExit = await executeCli(["--bogus"], {
      runner,
      writeOut: () => {},
      writeErr: (text) => {
        errOut += text;
      },
    });
    expect(badFlagExit).toBe(1);
    expect(errOut).toContain("unknown argument: --bogus");
  });
});

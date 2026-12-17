import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CapError,
  capForVerb,
  command,
  freePort,
  isGroupAlive,
  readJSON,
  spawnOwned,
  withCap,
  writeJSON,
} from "../../src/proc.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await fs.readFile(filePath, "utf8");
      if (content.trim().length > 0) return content.trim();
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test("freePort allocates an ephemeral loopback TCP port", async () => {
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
});

test("writeJSON writes atomically without leaving temp files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proc-json-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, "nested", "data.json");
  await writeJSON(target, { ok: true, count: 3 });
  assert.deepEqual(await readJSON(target), { ok: true, count: 3 });
  assert.deepEqual(await fs.readdir(path.dirname(target)), ["data.json"]);
});

test("capForVerb returns documented per-verb caps", () => {
  assert.equal(capForVerb("check"), 540_000);
  assert.equal(capForVerb("look"), 120_000);
  assert.equal(capForVerb("record"), 1_800_000);
  assert.equal(capForVerb("doctor"), 60_000);
  assert.equal(capForVerb("init"), 30_000);
  assert.equal(capForVerb("video"), 300_000);
  assert.equal(capForVerb("publish"), 120_000);
  assert.equal(capForVerb("clean"), 30_000);
  assert.equal(capForVerb("open"), null);
});

test("withCap kills the whole owned process group including grandchild PIDs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proc-group-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const pidsFile = path.join(root, "pids.json");

  const childScript = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;

  await assert.rejects(
    withCap(
      250,
      async () => {
        const proc = spawnOwned({
          command: ["node", "-e", childScript],
          graceMs: 100,
        });
        await waitForFile(pidsFile);
        await proc.wait();
      },
      { graceMs: 100 },
    ),
    CapError,
  );

  const raw: unknown = JSON.parse(await fs.readFile(pidsFile, "utf8"));
  assert.ok(typeof raw === "object" && raw !== null && "child" in raw && "grandchild" in raw);
  const childPid = Number(raw.child);
  const grandchildPid = Number(raw.grandchild);
  assert.ok(Number.isInteger(childPid) && Number.isInteger(grandchildPid));
  assert.equal(isPidAlive(childPid), false, `child PID ${childPid} leaked`);
  assert.equal(isPidAlive(grandchildPid), false, `grandchild PID ${grandchildPid} leaked`);
  assert.equal(isGroupAlive(childPid), false);
});

test("stop sends SIGTERM first and escalates to SIGKILL after grace period", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proc-sigkill-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const readyFile = path.join(root, "ready.json");
  const sigtermFile = path.join(root, "sigterm.txt");

  const stubbornScript = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    process.on("SIGTERM", () => {
      fs.writeFileSync(${JSON.stringify(sigtermFile)}, "caught");
    });
    const grandchild = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
      { stdio: "ignore" },
    );
    fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;

  const proc = spawnOwned({
    command: ["node", "-e", stubbornScript],
    graceMs: 120,
  });
  const raw: unknown = JSON.parse(await waitForFile(readyFile));
  assert.ok(typeof raw === "object" && raw !== null && "child" in raw && "grandchild" in raw);
  const childPid = Number(raw.child);
  const grandchildPid = Number(raw.grandchild);

  assert.equal(isPidAlive(childPid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  await proc.stop({ graceMs: 120 });

  assert.equal(await fs.readFile(sigtermFile, "utf8"), "caught");
  assert.equal(isPidAlive(childPid), false, "child PID survived SIGKILL");
  assert.equal(isPidAlive(grandchildPid), false, "grandchild PID survived SIGKILL");
});

test("command runs argv without a shell and captures stdout/stderr", async () => {
  const res = await command(["node", "-e", "console.log('hello-proc')"]);
  assert.equal(res.code, 0);
  assert.equal(res.stdout.trim(), "hello-proc");

  const fail = await command(["node", "-e", "process.stderr.write('boom'); process.exit(3)"], {
    allowFailure: true,
  });
  assert.equal(fail.code, 3);
  assert.equal(fail.stderr, "boom");
});

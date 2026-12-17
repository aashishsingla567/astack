import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeJSON } from "../../src/fsutil.ts";
import {
  CapError,
  VERB_CAPS_MS,
  command,
  freePort,
  isGroupAlive,
  readJSON,
  spawnOwned,
  withCap,
} from "../../src/proc.ts";

const procModulePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/proc.ts",
);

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

async function waitForTailJSON(
  proc: ReturnType<typeof spawnOwned>,
  timeoutMs = 5000,
): Promise<{ child: number; grandchild: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = proc.tail().split("\n").find((l) => l.startsWith("{"));
    if (line) {
      const parsed: unknown = JSON.parse(line);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "child" in parsed &&
        "grandchild" in parsed
      ) {
        return { child: Number(parsed.child), grandchild: Number(parsed.grandchild) };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for child/grandchild PIDs; tail: ${proc.tail()}`);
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

test("VERB_CAPS_MS defines documented per-verb caps", () => {
  assert.equal(VERB_CAPS_MS.check, 540_000);
  assert.equal(VERB_CAPS_MS.look, 120_000);
  assert.equal(VERB_CAPS_MS.record, 1_800_000);
  assert.equal(VERB_CAPS_MS.doctor, 60_000);
  assert.equal(VERB_CAPS_MS.init, 30_000);
  assert.equal(VERB_CAPS_MS.video, 300_000);
  assert.equal(VERB_CAPS_MS.publish, 120_000);
  assert.equal(VERB_CAPS_MS.clean, 30_000);
  assert.equal(VERB_CAPS_MS.schema, 30_000);
  assert.equal(VERB_CAPS_MS.open, null);
});

test("withCap kills the whole owned process group including grandchild PIDs", async () => {
  const childScript = `
    import { spawn } from "node:child_process";
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    console.log(JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
    setInterval(() => {}, 1000);
  `;

  const proc = spawnOwned({
    command: ["node", "-e", childScript],
    graceMs: 100,
  });
  cleanups.push(() => proc.stop({ graceMs: 100 }));

  const { child: childPid, grandchild: grandchildPid } = await waitForTailJSON(proc);
  assert.ok(Number.isInteger(childPid) && Number.isInteger(grandchildPid));
  assert.equal(isPidAlive(childPid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  await assert.rejects(
    withCap(150, () => proc.wait(), { graceMs: 100 }),
    CapError,
  );

  assert.equal(isPidAlive(childPid), false, `child PID ${childPid} leaked`);
  assert.equal(isPidAlive(grandchildPid), false, `grandchild PID ${grandchildPid} leaked`);
  assert.equal(isGroupAlive(childPid), false);
});

test("withCap rejects at cap + grace even when in-process work ignores the abort signal", async () => {
  let sawAbort = false;
  const startedAt = Date.now();
  await assert.rejects(
    withCap(
      60,
      async (signal) => {
        signal.addEventListener(
          "abort",
          () => {
            sawAbort = true;
          },
          { once: true },
        );
        return await new Promise<void>(() => {
          // Intentionally never settles and ignores the abort signal.
        });
      },
      { graceMs: 60 },
    ),
    CapError,
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(sawAbort, true);
  assert.ok(elapsed >= 100 && elapsed < 1000, `expected cap + grace (~120ms), got ${elapsed}ms`);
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

test("SIGHUP stops owned process groups and prints RESULT interrupted before exit 2", async () => {
  const parentScript = `
    import { spawnOwned } from ${JSON.stringify(procModulePath)};
    const childScript = \`
      import { spawn } from "node:child_process";
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      console.log(JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
      setInterval(() => {}, 1000);
    \`;
    const proc = spawnOwned({ command: ["node", "-e", childScript], graceMs: 100 });
    const waitReady = async () => {
      while (!proc.tail().includes("grandchild")) {
        await new Promise((r) => setTimeout(r, 20));
      }
      console.log("READY:" + proc.tail().split("\\n").find((l) => l.startsWith("{")));
    };
    await waitReady();
    await proc.wait();
  `;

  const parent = spawn(process.execPath, ["-e", parentScript], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childPid: number | undefined;
  let grandchildPid: number | undefined;
  cleanups.push(() => {
    if (parent.pid && isPidAlive(parent.pid)) process.kill(parent.pid, "SIGKILL");
    if (childPid && isPidAlive(childPid)) process.kill(childPid, "SIGKILL");
    if (grandchildPid && isPidAlive(grandchildPid)) process.kill(grandchildPid, "SIGKILL");
  });

  let stdout = "";
  let stderr = "";
  parent.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  parent.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const readyLine = stdout.split("\n").find((l) => l.startsWith("READY:"));
    if (readyLine) {
      const parsed: unknown = JSON.parse(readyLine.slice("READY:".length));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "child" in parsed &&
        "grandchild" in parsed
      ) {
        childPid = Number(parsed.child);
        grandchildPid = Number(parsed.grandchild);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(childPid !== undefined && grandchildPid !== undefined, `never saw READY: ${stdout}\n${stderr}`);
  assert.equal(isPidAlive(childPid), true);
  assert.equal(isPidAlive(grandchildPid), true);

  assert.ok(parent.pid);
  process.kill(parent.pid, "SIGHUP");

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    parent.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 2, `expected exit 2, got ${exit.code} (${exit.signal})\n${stderr}`);
  assert.match(stdout, /^RESULT interrupted$/m);
  assert.equal(isPidAlive(childPid), false, `child PID ${childPid} leaked after SIGHUP`);
  assert.equal(isPidAlive(grandchildPid), false, `grandchild PID ${grandchildPid} leaked after SIGHUP`);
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

test("registerInterruptCleanup runs registered async cleanups with a bound before stopping groups and prints RESULT interrupted once", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ui-verify-proc-cleanup-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const cleanedFile = path.join(root, "cleaned.txt");
  const removedFile = path.join(root, "should-not-run.txt");

  const parentScript = `
    import fs from "node:fs/promises";
    import { registerInterruptCleanup, spawnOwned } from ${JSON.stringify(procModulePath)};
    registerInterruptCleanup(async () => {
      await new Promise((r) => setTimeout(r, 30));
      await fs.writeFile(${JSON.stringify(cleanedFile)}, "ok");
    });
    const unregister = registerInterruptCleanup(async () => {
      await fs.writeFile(${JSON.stringify(removedFile)}, "unexpected");
    });
    unregister();
    registerInterruptCleanup(() => new Promise(() => {}));
    const proc = spawnOwned({ command: ["node", "-e", "console.log('CHILD:' + process.pid); setInterval(() => {}, 1000)"], graceMs: 100 });
    while (!proc.tail().includes("CHILD:")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log("READY:" + proc.tail().split("\\n").find((l) => l.startsWith("CHILD:")).slice("CHILD:".length));
    await proc.wait();
  `;

  const parent = spawn(process.execPath, ["-e", parentScript], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childPid: number | undefined;
  cleanups.push(() => {
    if (parent.pid && isPidAlive(parent.pid)) process.kill(parent.pid, "SIGKILL");
    if (childPid && isPidAlive(childPid)) process.kill(childPid, "SIGKILL");
  });

  let stdout = "";
  let stderr = "";
  parent.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  parent.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const line = stdout.split("\n").find((l) => l.startsWith("READY:"));
    if (line) {
      childPid = Number(line.slice("READY:".length));
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(childPid !== undefined && Number.isInteger(childPid), `never saw READY: ${stdout}\n${stderr}`);
  assert.ok(parent.pid);
  process.kill(parent.pid, "SIGINT");
  await new Promise((r) => setTimeout(r, 20));
  process.kill(parent.pid, "SIGINT");

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    parent.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 2, `expected exit 2, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);
  assert.equal((stdout.match(/^RESULT interrupted$/gm) ?? []).length, 1);
  assert.equal(await fs.readFile(cleanedFile, "utf8"), "ok");
  await assert.rejects(fs.access(removedFile));
  assert.equal(isPidAlive(childPid), false, `child PID ${childPid} leaked`);
});

test("registerInterruptCleanup reports rejecting cleanups even when another cleanup hits the 1s bound", async () => {
  const parentScript = `
    import { registerInterruptCleanup } from ${JSON.stringify(procModulePath)};
    registerInterruptCleanup(async () => {
      throw new Error("cleanup exploded");
    });
    registerInterruptCleanup(() => new Promise(() => {}));
    console.log("READY");
    setInterval(() => {}, 1000);
  `;

  const parent = spawn(process.execPath, ["-e", parentScript], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => {
    if (parent.pid && isPidAlive(parent.pid)) process.kill(parent.pid, "SIGKILL");
  });

  let stdout = "";
  let stderr = "";
  parent.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  parent.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });

  const deadline = Date.now() + 5000;
  while (!stdout.includes("READY") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(stdout.includes("READY"), `never saw READY: ${stdout}\n${stderr}`);
  assert.ok(parent.pid);
  process.kill(parent.pid, "SIGINT");

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    parent.once("close", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exit.code, 2, `expected exit 2, got ${exit.code} (${exit.signal})\n${stdout}\n${stderr}`);
  assert.equal((stdout.match(/^RESULT interrupted$/gm) ?? []).length, 1);
  assert.match(stderr, /Interrupt cleanup failed: cleanup exploded/);
  assert.match(stderr, /Interrupt cleanup timed out after 1000ms/);
});

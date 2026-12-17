import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createLogServer } from "./log-server";
import { formatEvent, getArg, matchesFilter, parseLogLine } from "./tailLogs";

const servers: http.Server[] = [];
const tempDirs: string[] = [];

function makeTempLogPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "debug-skill-test-"));
  tempDirs.push(dir);
  return path.join(dir, ".debug", "logs.jsonl");
}

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

async function startServer(logPath: string): Promise<{ readonly baseUrl: string }> {
  const server = createLogServer(logPath);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!isAddressInfo(address)) {
    throw new Error("Expected TCP server address");
  }
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("log-server", () => {
  test("handles CORS preflight OPTIONS requests", async () => {
    const { baseUrl } = await startServer(makeTempLogPath());
    const response = await fetch(`${baseUrl}/log`, { method: "OPTIONS" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toBe("Content-Type");
  });

  test("appends valid JSON payloads posted to /log as JSONL lines", async () => {
    const logPath = makeTempLogPath();
    const { baseUrl } = await startServer(logPath);

    const first = await fetch(`${baseUrl}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ts: "2026-01-01T00:00:00Z", args: ["cart", { count: 2 }] }),
    });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("ok");

    const second = await fetch(`${baseUrl}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{\n  "ts": "2026-01-01T00:00:01Z",\n  "args": ["done"]\n}',
    });
    expect(second.status).toBe(200);

    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: "2026-01-01T00:00:00Z",
      args: ["cart", { count: 2 }],
    });
    expect(JSON.parse(lines[1] ?? "")).toEqual({
      ts: "2026-01-01T00:00:01Z",
      args: ["done"],
    });
  });

  test("rejects invalid JSON on /log with 400 and writes nothing", async () => {
    const logPath = makeTempLogPath();
    const { baseUrl } = await startServer(logPath);

    const response = await fetch(`${baseUrl}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("invalid json");
    expect(fs.existsSync(logPath)).toBe(false);
  });

  test("returns 404 for unknown routes or methods", async () => {
    const { baseUrl } = await startServer(makeTempLogPath());

    const wrongPath = await fetch(`${baseUrl}/`, { method: "POST", body: "{}" });
    expect(wrongPath.status).toBe(404);

    const wrongMethod = await fetch(`${baseUrl}/log`, { method: "GET" });
    expect(wrongMethod.status).toBe(404);
  });
});

describe("tailLogs", () => {
  test("formatEvent formats primitives, null, undefined, and objects", () => {
    const line = formatEvent({
      ts: "12:00:00",
      args: ["state:", { ok: true }, 42, null, undefined],
    });
    expect(line).toBe('[12:00:00] state: {"ok":true} 42 null undefined');
  });

  test("matchesFilter matches case-insensitively across strings and serialized objects", () => {
    const event = {
      ts: "12:00:00",
      args: ["API response", { status: 500, detail: "TimeoutError" }],
    };

    expect(matchesFilter(event, null)).toBe(true);
    expect(matchesFilter(event, "")).toBe(true);
    expect(matchesFilter(event, "api response")).toBe(true);
    expect(matchesFilter(event, "timeouterror")).toBe(true);
    expect(matchesFilter(event, "500")).toBe(true);
    expect(matchesFilter(event, "missing")).toBe(false);
  });

  test("parseLogLine validates JSONL lines without unsafe casts", () => {
    expect(parseLogLine('{"ts":"t1","args":["hello",1]}')).toEqual({
      ts: "t1",
      args: ["hello", 1],
    });
    expect(parseLogLine("not json")).toBeNull();
    expect(parseLogLine('{"ts":123,"args":[]}')).toBeNull();
    expect(parseLogLine('{"ts":"t1","args":"nope"}')).toBeNull();
  });

  test("getArg extracts flag values and handles missing flags", () => {
    expect(getArg(["--search", "cart"], "--search")).toBe("cart");
    expect(getArg(["--search"], "--search")).toBeUndefined();
    expect(getArg(["--help"], "--search")).toBeUndefined();
  });
});

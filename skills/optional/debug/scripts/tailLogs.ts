import fs from "node:fs";
import path from "node:path";

export interface LogEvent {
  ts: string;
  args: unknown[];
}

// --- Config ---

const DEFAULT_LOG_PATH = path.resolve(".debug/logs.jsonl");

export function getArg(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

export function isLogEvent(value: unknown): value is LogEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return "ts" in value && typeof value.ts === "string" && "args" in value && Array.isArray(value.args);
}

export function parseLogLine(line: string): LogEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isLogEvent(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// --- Formatting ---

export function formatEvent(event: LogEvent): string {
  const prefix = `[${event.ts}]`;
  const formatted = event.args
    .map((arg) => {
      if (arg === null) return "null";
      if (arg === undefined) return "undefined";
      if (typeof arg === "object") return JSON.stringify(arg);
      return String(arg);
    })
    .join(" ");
  return `${prefix} ${formatted}`;
}

// --- Filtering ---

export function matchesFilter(event: LogEvent, searchFilter: string | null): boolean {
  if (searchFilter !== null && searchFilter !== "") {
    const text = event.args
      .map((arg) => (typeof arg === "object" ? JSON.stringify(arg) : String(arg)))
      .join(" ");
    if (!text.toLowerCase().includes(searchFilter.toLowerCase())) return false;
  }
  return true;
}

// --- CLI ---

function main(): void {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: node tailLogs.ts [options]

Tail the JSONL log file in real time.

Options:
  --search <text>   Filter logs containing this text
  -h, --help        Show this help message

Log path: ${DEFAULT_LOG_PATH}`);
    process.exit(0);
  }

  const searchFilter = getArg(args, "--search") ?? null;

  if (!fs.existsSync(DEFAULT_LOG_PATH)) {
    console.log(`Waiting for log file at ${DEFAULT_LOG_PATH}...`);
  }

  let lastSize = 0;

  function poll(): void {
    if (!fs.existsSync(DEFAULT_LOG_PATH)) {
      setTimeout(poll, 500);
      return;
    }

    const stat = fs.statSync(DEFAULT_LOG_PATH);
    if (stat.size > lastSize) {
      const fd = fs.openSync(DEFAULT_LOG_PATH, "r");
      const buffer = Buffer.alloc(stat.size - lastSize);
      fs.readSync(fd, buffer, 0, buffer.length, lastSize);
      fs.closeSync(fd);
      lastSize = stat.size;

      const lines = buffer.toString("utf-8").split("\n").filter(Boolean);
      for (const line of lines) {
        const event = parseLogLine(line);
        if (event !== null && matchesFilter(event, searchFilter)) {
          console.log(formatEvent(event));
        }
      }
    }

    setTimeout(poll, 300);
  }

  console.log(`Tailing ${DEFAULT_LOG_PATH}${searchFilter ? ` (search: ${searchFilter})` : ""}`);
  poll();
}

if (import.meta.main) {
  main();
}

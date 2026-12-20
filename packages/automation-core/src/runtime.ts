import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

export const hash = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const readJSON = async (file: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(file, "utf8"));

export async function writeJSON(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

/** Runs every task in order even when one fails, then reports every failure under `label`. */
export async function runAll(tasks: Array<() => Promise<void>>, label: string): Promise<void> {
  const errors: unknown[] = [];
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, label);
}

export async function command(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
) {
  const executable = argv[0];
  if (!Array.isArray(argv) || !executable || argv.some((v) => typeof v !== "string")) {
    throw new Error("Commands must be nonempty string arrays");
  }
  return new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child = spawn(executable, argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      const result = { code, signal, stdout, stderr };
      if (code !== 0 && !options.allowFailure) {
        reject(
          new Error(`Command ${executable} failed (${code ?? signal}): ${stderr.slice(-1800)}`),
        );
      } else {
        resolve(result);
      }
    });
  });
}

/** Accepts an http or https URL without credentials, since the URL is written into evidence. */
export function parseBaseURL(value: unknown): string {
  if (typeof value !== "string" || !URL.canParse(value)) {
    throw new Error("baseURL must be an http or https URL");
  }
  const { protocol, username, password } = new URL(value);
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("baseURL must be an http or https URL");
  }
  if (username !== "" || password !== "") {
    throw new Error("baseURL must not contain credentials");
  }
  return value;
}

export function expand(argv: string[], replacements: Record<string, string | number>, pattern = /\{([A-Z_]+)\}/g): string[] {
  return argv.map((arg) =>
    arg.replace(pattern, (_, key: string) => {
      if (!Object.hasOwn(replacements, key)) {
        throw new Error(`Unknown command placeholder: ${key}`);
      }
      return String(replacements[key]);
    }),
  );
}

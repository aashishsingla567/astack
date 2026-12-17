import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** Writes JSON atomically via a temporary sibling file and rename. */
export async function writeJSON(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.rm(temp, { force: true });
    }
  }
}

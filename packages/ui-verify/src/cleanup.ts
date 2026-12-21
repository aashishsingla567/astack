import fs from "node:fs/promises";
import path from "node:path";
import { readJSON } from "automation-core/runtime";
import { isRecord, literal, object, optional, string } from "automation-core/schema";

const cleanupResultSchema = object({
  id: string,
  runDir: string,
  retention: literal("compact"),
  finishedAt: optional(string),
});

const publicationReceiptSchema = object({
  prURL: string,
  status: string,
});

export async function cleanCompact(
  artifactsRoot: string,
  { keep = 1, prURL, preserveId }: { keep?: number; prURL?: string; preserveId?: string } = {},
) {
  if (!Number.isInteger(keep) || keep < 0) throw new Error("keep must be a nonnegative integer");
  artifactsRoot = path.resolve(artifactsRoot);
  const entries = await fs.readdir(artifactsRoot, { withFileTypes: true }).catch((e: unknown) => {
    if (isRecord(e) && e.code === "ENOENT") return [];
    throw e;
  });
  const candidates: Array<{ dir: string; id: string; finishedAt: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+-[a-f0-9]{8}$/.test(entry.name)) continue;
    const dir = path.join(artifactsRoot, entry.name);
    if (
      await fs.access(path.join(dir, ".packaging.lock")).then(
        () => true,
        () => false,
      )
    ) {
      continue;
    }
    const result = await readJSON(path.join(dir, "result.json")).catch(() => null);
    if (!cleanupResultSchema.is(result) || result.id !== entry.name || result.runDir !== dir) {
      continue;
    }
    if (prURL) {
      const receipt = await readJSON(path.join(dir, "publication.json")).catch(() => null);
      if (
        !publicationReceiptSchema.is(receipt) ||
        receipt.prURL !== prURL ||
        !["published", "already-published"].includes(receipt.status)
      ) {
        continue;
      }
    }
    candidates.push({ dir, id: entry.name, finishedAt: result.finishedAt ?? "" });
  }
  candidates.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  const protectedIds = new Set(candidates.slice(0, keep).map((c) => c.id));
  if (preserveId) protectedIds.add(preserveId);
  const removed: string[] = [];
  for (const c of candidates) {
    if (!protectedIds.has(c.id)) {
      await fs.rm(c.dir, { recursive: true, force: true });
      removed.push(c.dir);
    }
  }
  return { removed, kept: candidates.filter((c) => protectedIds.has(c.id)).map((c) => c.dir) };
}

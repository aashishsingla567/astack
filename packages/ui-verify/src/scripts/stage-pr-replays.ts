import fs from "node:fs/promises";
import path from "node:path";
import { readJSON } from "../proc.ts";
import { stageReplayArtifact } from "../replay-artifact.ts";
import { launchChromium } from "../project.ts";
import { candidateResultSchema, type CandidateResult } from "../schemas.ts";

const runs = path.resolve(".ui-verify/runs");
const candidates: Array<{ dir: string; result: CandidateResult }> = [];
for (const name of await fs.readdir(runs)) {
  const dir = path.join(runs, name);
  const raw = await readJSON(path.join(dir, "result.json")).catch(() => null);
  const parsed = candidateResultSchema.safeParse(raw);
  if (parsed.success && parsed.data.cases.some((item) => item.id === "REPLAY-FLOW")) {
    candidates.push({ dir, result: parsed.data });
  }
}
candidates.sort((a, b) => b.result.finishedAt.localeCompare(a.result.finishedAt));
const latest = candidates[0];
if (!latest || latest.result.identity.head !== process.env.EXPECTED_HEAD) {
  throw new Error("No replay pilot for the expected PR head");
}
const out = process.env.REPLAY_ARTIFACT_DIR;
if (!out) throw new Error("REPLAY_ARTIFACT_DIR is required");
const browser = await launchChromium();
let manifest;
try {
  manifest = await stageReplayArtifact(latest.dir, out, "examples/replays/manual", { browser });
} finally {
  await browser.close();
}
console.log(
  JSON.stringify({
    runId: manifest.runId,
    testedCommit: manifest.testedCommit,
    files: manifest.entries.length,
  }),
);

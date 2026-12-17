import fs from "node:fs/promises";
import path from "node:path";
import { readJSON } from "../core.ts";
import { stageReplayArtifact } from "../replay-artifact.ts";
import { launchChromium } from "../render-video.ts";
import { array, object, string, type Infer } from "../schema.ts";
import { identitySchema } from "../types.ts";

const candidateResultSchema = object({
  finishedAt: string,
  identity: identitySchema,
  cases: array(object({ id: string })),
});
type CandidateResult = Infer<typeof candidateResultSchema>;

const runs = path.resolve(".ui-verify/runs");
const candidates: Array<{ dir: string; result: CandidateResult }> = [];
for (const name of await fs.readdir(runs)) {
  const dir = path.join(runs, name);
  const raw = await readJSON(path.join(dir, "result.json")).catch(() => null);
  if (candidateResultSchema.is(raw) && raw.cases.some((item) => item.id === "REPLAY-FLOW")) {
    candidates.push({ dir, result: raw });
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

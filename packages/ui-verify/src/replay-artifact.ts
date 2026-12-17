import fs from "node:fs/promises";
import path from "node:path";
import { writeJSON } from "./fsutil.ts";
import { hash, readJSON } from "./proc.ts";
import { writeReplaySteps } from "./replay-steps.ts";
import { array, number, object, optional, parse, string } from "./schema.ts";
import { identitySchema, replaySummarySchema } from "./types.ts";
import type { Browser } from "@playwright/test";

export interface ArtifactFileDigest {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ReplayArtifactFiles {
  player: ArtifactFileDigest;
  events: ArtifactFileDigest;
  timeline: ArtifactFileDigest;
}

export interface ReplayStepEvidenceSummary {
  steps: number;
  totalMarkers: number;
  recordingSha256: string;
  files: ArtifactFileDigest[];
}

export interface ReplayArtifactEntry {
  caseId: string;
  outcome: string;
  source: "automated" | "manual";
  build: string;
  replayStatus?: string;
  documents?: number;
  files: ReplayArtifactFiles;
  stepEvidence?: ReplayStepEvidenceSummary;
}

export interface ReplayArtifactManifest {
  version: number;
  runId: string;
  testedCommit: string;
  entries: ReplayArtifactEntry[];
  video?: ArtifactFileDigest & { duration: number; source: string };
}

const stageCaseSchema = object({
  id: string,
  outcome: string,
  requirement: optional(string),
  expected: optional(string),
  replay: optional(replaySummarySchema),
});

const stageResultSchema = object({
  id: string,
  identity: identitySchema,
  cases: array(stageCaseSchema),
  review: optional(object({ path: string, sha256: string })),
});

const stageReviewSchema = object({
  sha256: string,
  duration: number,
  source: optional(string),
});

const stepsReportSchema = object({
  steps: array(object({ id: string, description: string })),
  limitations: array(string),
});

const replayFileKinds = [
  ["player", "html"],
  ["events", "json.gz"],
  ["timeline", "txt"],
] as const;

export const replayArtifactMarker = "<!-- ui-verify:replay-artifact -->";

export async function stageReplayArtifact(
  runDir: string,
  outDir: string,
  manualDir?: string,
  { browser }: { browser?: Browser } = {},
): Promise<ReplayArtifactManifest> {
  const root = await fs.realpath(runDir);
  const result = parse(stageResultSchema, await readJSON(path.join(root, "result.json")), "result.json");
  if (result.identity.dirty) throw new Error("PR replay artifacts require a clean tested commit");
  const testedCommit = result.identity.head ?? "unknown";
  const entries: ReplayArtifactEntry[] = [];
  await fs.mkdir(outDir, { recursive: true });
  if ((await fs.readdir(outDir)).length) {
    throw new Error("Replay artifact staging directory must be empty");
  }

  async function copy(
    sourceRoot: string,
    relative: string,
    destination: string,
    expectedHash: string,
  ): Promise<ArtifactFileDigest> {
    const base = await fs.realpath(sourceRoot);
    const source = await fs.realpath(path.join(base, relative));
    if (!source.startsWith(base + path.sep)) {
      throw new Error("Replay artifact file is outside its bundle");
    }
    const bytes = await fs.readFile(source);
    if (bytes.length > 20_000_000 || hash(bytes) !== expectedHash) {
      throw new Error("Replay artifact changed after packaging");
    }
    const target = path.join(outDir, destination);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    return { path: destination, sha256: expectedHash, bytes: bytes.length };
  }

  for (const item of result.cases) {
    const replay = item.replay;
    if (!replay?.files) continue;
    if (!/^[A-Z][A-Z0-9_-]*$/.test(item.id)) throw new Error("Invalid replay case ID");
    const copied: Partial<ReplayArtifactFiles> = {};
    for (const [kind, ext] of replayFileKinds) {
      const relative = `replays/${item.id}.${ext}`;
      if (replay.files[kind] !== relative) throw new Error("Invalid replay artifact path");
      const expectedSha = replay.sha256?.[kind];
      if (!expectedSha) throw new Error(`Missing replay artifact sha256 for ${kind}`);
      copied[kind] = await copy(root, relative, `automated/${item.id}.${ext}`, expectedSha);
    }
    if (!copied.player || !copied.events || !copied.timeline) {
      throw new Error("Incomplete replay files");
    }
    entries.push({
      caseId: item.id,
      outcome: item.outcome,
      source: "automated",
      build: testedCommit,
      ...(replay.status !== undefined ? { replayStatus: replay.status } : {}),
      ...(replay.documents !== undefined ? { documents: replay.documents } : {}),
      files: { player: copied.player, events: copied.events, timeline: copied.timeline },
    });
  }

  if (manualDir) {
    const copied: Partial<ReplayArtifactFiles> = {};
    for (const [kind, ext] of replayFileKinds) {
      const relative = `replay.${ext}`;
      const bytes = await fs.readFile(path.join(manualDir, relative));
      copied[kind] = await copy(manualDir, relative, `manual/replay.${ext}`, hash(bytes));
    }
    if (!copied.player || !copied.events || !copied.timeline) {
      throw new Error("Incomplete manual replay files");
    }
    entries.push({
      caseId: "MANUAL-NATIVE-SAMPLE",
      outcome: "observed-only",
      source: "manual",
      build: "unknown",
      files: { player: copied.player, events: copied.events, timeline: copied.timeline },
    });
  }

  if (!entries.length) throw new Error("No replay files to stage");
  if (browser) {
    for (const entry of entries) {
      const relative =
        entry.source === "manual" ? "manual/steps" : `automated/${entry.caseId}-steps`;
      const item = result.cases.find((c) => c.id === entry.caseId);
      const details = item
        ? { requirement: item.requirement, expected: item.expected, outcome: item.outcome }
        : { outcome: entry.outcome };
      const evidence = await writeReplaySteps(
        path.join(outDir, entry.files.events.path),
        path.join(outDir, entry.files.player.path),
        path.join(outDir, relative),
        { browser, details },
      );
      entry.stepEvidence = {
        ...evidence,
        files: evidence.files.map((f) => ({ ...f, path: `${relative}/${f.path}` })),
      };
    }
  }

  let video: ReplayArtifactManifest["video"];
  if (result.review) {
    if (result.review.path !== "review.mp4") throw new Error("Invalid review video path");
    const review = parse(
      stageReviewSchema,
      await readJSON(path.join(root, "review.json")),
      "review.json",
    );
    if (
      review.sha256 !== result.review.sha256 ||
      !Number.isFinite(review.duration) ||
      review.duration <= 0
    ) {
      throw new Error("Invalid review video metadata");
    }
    video = {
      ...(await copy(root, "review.mp4", "review.mp4", review.sha256)),
      duration: review.duration,
      source: review.source === "rrweb-replay" ? "rrweb-replay-render" : "scoped-browser-capture",
    };
  }

  const manifest: ReplayArtifactManifest = {
    version: 1,
    runId: result.id,
    testedCommit,
    entries,
    ...(video ? { video } : {}),
  };
  await writeJSON(path.join(outDir, "replay-index.json"), manifest);
  await fs.writeFile(
    path.join(outDir, "README.txt"),
    "Start with agent-guide.md for LLM analysis. Each steps.md pairs factual action descriptions with before/after PNGs; steps.json retains exact timestamps and limitations. Images are reconstructed with rrweb and may differ from original browser pixels. Read replay-index.json for provenance. review.mp4 contains scoped automated browser capture for GitHub native playback (for rrweb runs it is rendered from the replays, with idle stretches skipped). Open each replay .html offline, or select its .json.gz in the generic rrweb player. Manual recordings retain their separate provenance. No recording backend or external data hosting is required.\n",
  );
  await fs.writeFile(
    path.join(outDir, "agent-guide.md"),
    "# Replay evidence for coding agents\n\nRead the relevant steps.md and open its referenced PNG files. Descriptions are deterministic observations, not model-generated explanations. Screenshots reconstruct recorded DOM; they are not original browser screenshots. Check missing/cropped/partial evidence before drawing conclusions. Raw rrweb processing is optional.\n\n" +
      entries
        .map((e) => {
          const stepsMd = e.stepEvidence?.files.find((f) => f.path.endsWith("/steps.md"));
          return `- ${e.caseId} (${e.source}; build ${e.build}; ${e.outcome}): ${stepsMd ? `[before/after screenshots and descriptions](${stepsMd.path})` : `step screenshots not generated; [text timeline](${e.files.timeline.path})`}`;
        })
        .join("\n") +
      "\n",
  );
  return manifest;
}

export async function replayArtifactComment(
  manifest: ReplayArtifactManifest,
  artifactDir: string,
  artifactUrl: string,
): Promise<string> {
  if (new URL(artifactUrl).protocol !== "https:") {
    throw new Error("PR evidence links require HTTPS");
  }
  let body = `${replayArtifactMarker}\n**Recordings and agent evidence**\n\n| Session | Result |\n|---|---|\n`;
  const labels: Record<string, string> = {
    "REPLAY-FLOW": "Save flow",
    "REPLAY-FAIL": "Known failure: saves 40 instead of 42",
    "REPLAY-LIMIT": "Capture limit",
    "MANUAL-NATIVE-SAMPLE": "Manual reproduction",
  };
  for (const entry of manifest.entries) {
    const bytes = await fs.readFile(path.join(artifactDir, entry.files.events.path));
    if (hash(bytes) !== entry.files.events.sha256) {
      throw new Error("Replay changed before creating its playback link");
    }
    const outcome =
      entry.replayStatus === "partial"
        ? "Partial recording"
        : entry.outcome === "observed-only"
          ? "Observed"
          : entry.outcome === "failed"
            ? "Expected failure"
            : entry.outcome;
    body += `| ${labels[entry.caseId] ?? entry.caseId} | ${outcome} |\n`;
  }
  body += `\nThe save failure is deliberate. The video covers scoped automated browser capture${manifest.video?.source === "rrweb-replay-render" ? ", rendered from the rrweb replays" : ""}; manual replays have separate provenance.\n\n[Replay files, video and LLM timelines](<${artifactUrl}>) · Tested \`${manifest.testedCommit.slice(0, 7)}\` · Artifact retention: 30 days\n\n<details>\n<summary>Evidence for coding agents</summary>\n\nStart with \`agent-guide.md\` in the artifact. Each \`steps.md\` pairs recorded action descriptions with before/after screenshots; \`steps.json\` records their exact timestamps and gaps. Screenshots are rrweb reconstructions, not original browser pixels. \`replay-index.json\` records hashes, outcomes and build identity. Full recordings and offline players stay in this PR check’s artifact. The video attachment plays directly on GitHub. No recording data is placed in player URLs or sent to another hosting service.\n`;
  let remaining = 14_000;
  for (const entry of manifest.entries) {
    let text: string;
    if (entry.stepEvidence) {
      const file = entry.stepEvidence.files.find((f) => f.path.endsWith("/steps.json"));
      if (!file) throw new Error("Missing steps.json in step evidence");
      const bytes = await fs.readFile(path.join(artifactDir, file.path));
      if (hash(bytes) !== file.sha256) throw new Error("Step evidence changed after packaging");
      const rawReport: unknown = JSON.parse(bytes.toString());
      const report = parse(stepsReportSchema, rawReport, "steps.json");
      text =
        report.steps.map((s) => `${s.id}: ${s.description}`).join("\n") +
        "\n" +
        report.limitations.join("\n");
    } else {
      text = await fs.readFile(path.join(artifactDir, entry.files.timeline.path), "utf8");
    }
    const limit = Math.min(5000, remaining);
    if (limit <= 0) break;
    if (text.length > limit) {
      text = text.slice(0, limit) + "\n[Excerpt limited; full text is in the artifact.]";
    }
    remaining -= text.length;
    const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    body += `\n**${entry.caseId}**\n\n${fence}text\n${text}\n${fence}\n`;
  }
  return body + "\n</details>\n";
}

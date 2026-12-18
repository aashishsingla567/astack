import path from "node:path";
import fs from "node:fs/promises";
import { command, hash } from "./core.ts";
import { readReplayReceipt } from "./replay.ts";
import { errorMessage, number, object, optional, parse, string, union } from "./schema.ts";
import type {
  CaseOutcome,
  EvidenceStatus,
  RawTestReport,
  RecordedTrace,
  RecordedVideo,
  ReplayOptions,
  ReplaySummary,
  TestAttempt,
} from "./types.ts";

export interface ReconcileCaseSpec {
  id: string;
  file: string;
  evidence: "page-video" | "none";
  evidenceReason?: string;
  requirement?: string;
  expected?: string;
  minimumAssertions?: number;
  minimumVideos?: number;
}

export interface ReconcileContract {
  root: string;
  profile?: { version?: number; replay?: ReplayOptions };
  manifest: { cases: ReconcileCaseSpec[] };
}

export interface ReconciledCase extends ReconcileCaseSpec {
  outcome: CaseOutcome;
  reasons: string[];
  attempt: TestAttempt | undefined;
  videos: RecordedVideo[];
  traces: RecordedTrace[];
  evidenceStatus: EvidenceStatus;
  replay?: ReplaySummary;
}

export interface ReconcileResult {
  cases: ReconciledCase[];
  issues: string[];
  counts: Record<CaseOutcome, number>;
  planned: number;
  executionStatus: "passed" | "incomplete-or-failed" | "unverified";
  evidenceStatus: "complete-per-page" | "incomplete";
  recordingScope: string;
}

const ffprobeSchema = object({
  format: optional(object({ duration: optional(union(string, number)) })),
});

export async function reconcile(
  contract: ReconcileContract,
  raw: RawTestReport,
  runDir: string,
  { runId = path.basename(runDir) }: { runId?: string } = {},
): Promise<ReconcileResult> {
  const cases: ReconciledCase[] = [];
  const issues: string[] = [];
  for (const planned of contract.manifest.cases) {
    const matches = (raw.tests ?? []).filter((t) => t.id === planned.id);
    let outcome: CaseOutcome;
    const reasons: string[] = [];
    const videos: RecordedVideo[] = [];
    const traces: RecordedTrace[] = [];
    const attempt = matches[0];
    if (!matches.length || !attempt) {
      outcome = "blocked";
      reasons.push("Planned case did not execute");
    } else if (matches.length !== 1) {
      outcome = "unverified";
      reasons.push("Case ID executed more than once; duplicate/retry/project ambiguity");
    } else if (attempt.file !== path.resolve(contract.root, planned.file)) {
      outcome = "unverified";
      reasons.push("Case executed from a different spec");
    } else if (attempt.status === "skipped") outcome = "skipped";
    else if (attempt.status === "interrupted") outcome = "cancelled";
    else if (attempt.status !== "passed" || attempt.expectedStatus !== "passed") {
      outcome = "failed";
      reasons.push("The attempt did not pass normally (expected failures do not count as passes)");
    } else if ((attempt.assertionErrors ?? 0) > 0) {
      outcome = "unverified";
      reasons.push("Errored assertion was swallowed by a passing test");
    } else if (attempt.assertions < (planned.minimumAssertions ?? 1)) {
      outcome = "unverified";
      reasons.push("No required runtime expect assertions were recorded");
    } else outcome = "passed";
    for (const attachment of attempt?.attachments ?? []) {
      if (attachment.name !== "video" && !attachment.contentType.startsWith("video/")) continue;
      try {
        const parsed: unknown = JSON.parse(
          (
            await command([
              "ffprobe",
              "-v",
              "error",
              "-show_entries",
              "format=duration",
              "-of",
              "json",
              attachment.path,
            ])
          ).stdout,
        );
        const metadata = parse(ffprobeSchema, parsed, "ffprobe output");
        const duration = Number(metadata.format?.duration);
        if (!(duration > 0)) throw new Error("Empty video");
        if (!attachment.path.startsWith(runDir + path.sep))
          throw new Error("Video is outside the owned run directory");
        videos.push({
          path: path.relative(runDir, attachment.path),
          duration,
          sha256: hash(await fs.readFile(attachment.path)),
        });
      } catch (e) {
        reasons.push(`Recording is invalid: ${errorMessage(e)}`);
      }
    }
    const resolvedRunDir = await fs.realpath(runDir).catch(() => path.resolve(runDir));
    for (const attachment of attempt?.attachments ?? []) {
      if (attachment.name !== "trace") continue;
      try {
        const realTrace = await fs.realpath(attachment.path);
        if (!realTrace.startsWith(resolvedRunDir + path.sep)) {
          throw new Error("Trace is outside the owned run directory");
        }
        const bytes = await fs.readFile(realTrace);
        if (!bytes.length) throw new Error("Empty trace");
        traces.push({
          path: path.relative(resolvedRunDir, realTrace),
          sha256: hash(bytes),
        });
      } catch (e) {
        reasons.push(`Trace is invalid: ${errorMessage(e)}`);
      }
    }
    let replay: ReplaySummary | undefined;
    if (contract.profile?.replay) {
      const attachments =
        attempt?.attachments?.filter((a) => a.name === "rrweb-replay") ?? [];
      replay = {
        provider: "rrweb",
        status: "unavailable",
        reason: "No replay receipt was recorded",
      };
      const receipt = attachments[0];
      if (
        receipt &&
        attachments.length === 1 &&
        matches.length === 1 &&
        attempt?.file === path.resolve(contract.root, planned.file)
      ) {
        try {
          replay = await readReplayReceipt(receipt, runDir, {
            runId,
            caseId: planned.id,
            details: { ...planned, outcome },
          });
        } catch {
          replay.reason = "Replay receipt is invalid; no links were accepted";
        }
      } else if (attachments.length > 1 || matches.length > 1) {
        replay.reason = "Replay attribution is ambiguous";
      }
    }
    // With rrweb the replay is the recording: its documents are the page tracks, and the
    // video is rendered from them at packaging time.
    let tracks = videos.length;
    if (contract.profile?.replay && replay) {
      tracks = replay.status === "recorded" ? (replay.documents ?? 0) : 0;
      if (planned.evidence === "page-video" && replay.status !== "recorded")
        reasons.push(
          `Recording is ${replay.status}: ${replay.reason ?? "capture limit or missing flush"}`,
        );
    }
    if (planned.evidence === "page-video" && tracks < (planned.minimumVideos ?? 1))
      reasons.push(
        `Recording count below planned minimum: ${tracks}/${planned.minimumVideos ?? 1}`,
      );
    if (planned.evidence === "page-video" && !contract.profile?.replay && !traces.length) {
      reasons.push("Trace is missing for page-video case");
    }
    const evidenceStatus: EvidenceStatus =
      planned.evidence === "none"
        ? "not-required"
        : tracks &&
            (Boolean(contract.profile?.replay) || traces.length > 0) &&
            !reasons.some((r) => r.startsWith("Recording") || r.startsWith("Trace"))
          ? "complete-per-page"
          : "incomplete";
    cases.push({
      ...planned,
      outcome,
      reasons,
      attempt,
      videos,
      traces,
      evidenceStatus,
      ...(replay ? { replay } : {}),
    });
  }
  for (const t of raw.tests ?? []) {
    if (!contract.manifest.cases.some((c) => c.id === t.id)) {
      issues.push(`Unplanned executed test: ${t.title ?? t.id ?? "unknown"}`);
    }
  }
  for (const e of raw.errors ?? []) {
    if (e.message) issues.push(e.message);
  }
  const count = (status: CaseOutcome) => cases.filter((c) => c.outcome === status).length;
  return {
    cases,
    issues,
    counts: {
      passed: count("passed"),
      failed: count("failed"),
      blocked: count("blocked"),
      skipped: count("skipped"),
      cancelled: count("cancelled"),
      unverified: count("unverified"),
    },
    planned: cases.length,
    executionStatus:
      cases.every((c) => c.outcome === "passed") && !issues.length && raw.status === "passed"
        ? "passed"
        : "incomplete-or-failed",
    evidenceStatus: cases.every((c) => c.evidenceStatus !== "incomplete")
      ? "complete-per-page"
      : "incomplete",
    recordingScope:
      "per-page, per-attempt; setup and between-case time are not recorded; multiple tabs have separate tracks",
  };
}

import path from "node:path";
import { readReplayReceipt } from "./replay.ts";
import type {
  CaseOutcome,
  EvidenceStatus,
  RawTestReport,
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
  profile?: { replay?: ReplayOptions };
  manifest: { cases: ReconcileCaseSpec[] };
}

export interface ReconciledCase extends ReconcileCaseSpec {
  outcome: CaseOutcome;
  reasons: string[];
  attempt: TestAttempt | undefined;
  evidenceStatus: EvidenceStatus;
  replay?: ReplaySummary;
}

export interface ReconcileResult {
  cases: ReconciledCase[];
  issues: string[];
  counts: Record<CaseOutcome, number>;
  planned: number;
  truncated: boolean;
  captureError: boolean;
  executionStatus: "passed" | "incomplete-or-failed" | "unverified";
  evidenceStatus: "complete-per-page" | "incomplete";
  recordingScope: string;
}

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

    let replay: ReplaySummary | undefined;
    const requireReplay = planned.evidence === "page-video" || Boolean(contract.profile?.replay);
    if (requireReplay) {
      const attachments = attempt?.attachments?.filter((a) => a.name === "rrweb-replay") ?? [];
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

    const tracks = replay?.status === "recorded" ? (replay.documents ?? 0) : 0;
    if (planned.evidence === "page-video") {
      if (!replay || replay.status !== "recorded") {
        reasons.push(
          `Recording is ${replay?.status ?? "unavailable"}: ${replay?.reason ?? "capture limit or missing flush"}`,
        );
      }
      if (tracks < (planned.minimumVideos ?? 1)) {
        reasons.push(
          `Recording count below planned minimum: ${tracks}/${planned.minimumVideos ?? 1}`,
        );
      }
    }

    const evidenceStatus: EvidenceStatus =
      planned.evidence === "none"
        ? "not-required"
        : tracks && !reasons.some((r) => r.startsWith("Recording"))
          ? "complete-per-page"
          : "incomplete";
    cases.push({
      ...planned,
      outcome,
      reasons,
      attempt,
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
  const truncated = cases.some((c) => c.replay?.status === "truncated");
  const captureError = cases.some((c) => c.replay?.status === "error");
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
    truncated,
    captureError,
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

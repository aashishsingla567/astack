export const DEFAULT_POLL_SECONDS = 30;
export const DEFAULT_MAX_FLAKY_RETRIES = 3;
export const DEFAULT_BOT_KEYWORDS: readonly string[] = ["codex", "github-actions"];

export const FAILED_RUN_CONCLUSIONS = new Set<string>([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

export const PENDING_CHECK_STATES = new Set<string>([
  "QUEUED",
  "IN_PROGRESS",
  "PENDING",
  "WAITING",
  "REQUESTED",
]);

export const TRUSTED_AUTHOR_ASSOCIATIONS = new Set<string>([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

export const MERGE_BLOCKING_REVIEW_DECISIONS = new Set<string>([
  "REVIEW_REQUIRED",
  "CHANGES_REQUESTED",
]);

export const MERGE_CONFLICT_OR_BLOCKING_STATES = new Set<string>([
  "BLOCKED",
  "DIRTY",
  "DRAFT",
  "UNKNOWN",
  "BEHIND",
]);

/** Error thrown when external JSON or state fails runtime schema validation. */
export class BabysitSchemaError extends Error {
  override readonly name = "BabysitSchemaError";
}

/** Error thrown when invoking the `gh` CLI fails or returns invalid output. */
export class GhCommandError extends Error {
  override readonly name = "GhCommandError";
}

/** Error thrown when CLI arguments fail validation. */
export class CliUsageError extends Error {
  override readonly name = "CliUsageError";
}

export type PrTarget =
  | { readonly kind: "auto" }
  | { readonly kind: "number"; readonly value: string }
  | { readonly kind: "url"; readonly value: string };

export type GhRunOutcome =
  | {
      readonly kind: "exited";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly kind: "spawn-error";
      readonly message: string;
    };

export type GhRunner = {
  readonly run: (args: readonly string[]) => Promise<GhRunOutcome>;
};

export type StateLoadResult = {
  readonly state: WatcherState;
  readonly fresh: boolean;
};

export type StateStore = {
  readonly load: (statePath: string) => Promise<StateLoadResult>;
  readonly save: (statePath: string, state: WatcherState) => Promise<void>;
};

export type Clock = {
  readonly nowSeconds: () => number;
};

export type Sleeper = {
  readonly sleepSeconds: (seconds: number, signal?: AbortSignal) => Promise<void>;
};

export type WatcherDeps = {
  readonly gh: GhRunner;
  readonly stateStore: StateStore;
  readonly clock: Clock;
  readonly sleeper: Sleeper;
};

export type WatchRunOptions = {
  readonly prTarget: PrTarget;
  readonly repo?: string;
  readonly pollSeconds: number;
  readonly maxFlakyRetries: number;
  readonly stateFile?: string;
  readonly botKeywords: readonly string[];
  readonly json: boolean;
};

export type CliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "doctor"; readonly json: boolean }
  | { readonly kind: "once"; readonly options: WatchRunOptions }
  | { readonly kind: "watch"; readonly options: WatchRunOptions }
  | { readonly kind: "retry_failed_now"; readonly options: WatchRunOptions };

export type PrInfo = {
  readonly number: number;
  readonly url: string;
  readonly repo: string;
  readonly head_sha: string;
  readonly head_branch: string;
  readonly state: string;
  readonly merged: boolean;
  readonly closed: boolean;
  readonly mergeable: string;
  readonly merge_state_status: string;
  readonly review_decision: string;
};

export type ChecksSummary = {
  readonly pending_count: number;
  readonly failed_count: number;
  readonly passed_count: number;
  readonly all_terminal: boolean;
};

export type FailedRun = {
  readonly run_id: number | string | null;
  readonly workflow_name: string;
  readonly status: string;
  readonly conclusion: string;
  readonly html_url: string;
};

export type FailedJob = {
  readonly run_id: number | string;
  readonly workflow_name: string;
  readonly run_status: string;
  readonly run_conclusion: string;
  readonly job_id: number | string | null;
  readonly job_name: string;
  readonly status: string;
  readonly conclusion: string;
  readonly html_url: string;
  readonly logs_endpoint: string | null;
};

export type ReviewItemKind = "issue_comment" | "review_comment" | "review";

export type ReviewItem = {
  readonly kind: ReviewItemKind;
  readonly id: string;
  readonly author: string;
  readonly author_association: string;
  readonly created_at: string;
  readonly body: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly url: string;
};

export type RecommendedAction =
  | "process_review_comment"
  | "stop_pr_closed"
  | "ready_to_merge"
  | "stop_exhausted_retries"
  | "diagnose_ci_failure"
  | "retry_failed_checks"
  | "idle";

export type RetryState = {
  readonly current_sha_retries_used: number;
  readonly max_flaky_retries: number;
};

export type WatcherSnapshot = {
  readonly pr: PrInfo;
  readonly checks: ChecksSummary;
  readonly failed_runs: readonly FailedRun[];
  readonly failed_jobs: readonly FailedJob[];
  readonly new_review_items: readonly ReviewItem[];
  readonly actions: readonly RecommendedAction[];
  readonly retry_state: RetryState;
};

export type OnceOutput = WatcherSnapshot & {
  readonly state_file: string;
};

export type WatchEvent =
  | {
      readonly event: "snapshot";
      readonly payload: {
        readonly snapshot: WatcherSnapshot;
        readonly state_file: string;
        readonly next_poll_seconds: number;
      };
    }
  | {
      readonly event: "stop";
      readonly payload: {
        readonly actions: readonly RecommendedAction[];
        readonly pr: PrInfo;
      };
    };

export type RetryReason =
  | "pr_closed"
  | "no_failed_pr_checks"
  | "no_failed_runs"
  | "checks_still_pending"
  | "retry_budget_exhausted"
  | "rerun_triggered"
  | "failed_runs_missing_ids";

export type RetryFailedResult = {
  readonly snapshot: WatcherSnapshot;
  readonly state_file: string;
  readonly rerun_attempted: boolean;
  readonly rerun_count: number;
  readonly rerun_run_ids: readonly (number | string)[];
  readonly reason: RetryReason;
};

export type DoctorReport =
  | {
      readonly ok: true;
      readonly gh: {
        readonly available: true;
        readonly version: string | null;
        readonly raw: string;
      };
    }
  | {
      readonly ok: false;
      readonly gh: {
        readonly available: false;
        readonly version: null;
        readonly raw: null;
        readonly error: string;
      };
    };

export type WatcherState = {
  pr: { readonly repo: string; readonly number: number } | Record<string, never>;
  started_at: number | null;
  last_seen_head_sha: string | null;
  retries_by_sha: Record<string, number>;
  seen_issue_comment_ids: string[];
  seen_review_comment_ids: string[];
  seen_review_ids: string[];
  last_snapshot_at: number | null;
};

export type GhOwnerRef = {
  readonly login: string;
  readonly name: string;
};

export type GhHeadRepository = {
  readonly name: string;
  readonly owner: GhOwnerRef | null;
};

export type GhPrViewPayload = {
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly headRepository: string | GhHeadRepository | null;
  readonly headRepositoryOwner: string | GhOwnerRef | null;
  readonly mergeable: string;
  readonly mergeStateStatus: string;
  readonly reviewDecision: string;
};

export type GhPrCheck = {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link: string;
  readonly workflow: string;
  readonly event: string;
  readonly startedAt: string;
  readonly completedAt: string;
};

export type GhWorkflowRun = {
  readonly id: number | string | null;
  readonly name: string;
  readonly display_title: string;
  readonly status: string;
  readonly conclusion: string;
  readonly html_url: string;
  readonly head_sha: string;
};

export type GhWorkflowJob = {
  readonly id: number | string | null;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
  readonly html_url: string;
};

export type GhIssueComment = {
  readonly id: number | string | null;
  readonly userLogin: string;
  readonly author_association: string;
  readonly created_at: string;
  readonly body: string;
  readonly html_url: string;
};

export type GhReviewComment = {
  readonly id: number | string | null;
  readonly pull_request_review_id: number | string | null;
  readonly userLogin: string;
  readonly author_association: string;
  readonly created_at: string;
  readonly body: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly original_line: number | null;
  readonly html_url: string;
};

export type GhReview = {
  readonly id: number | string | null;
  readonly userLogin: string;
  readonly author_association: string;
  readonly state: string;
  readonly submitted_at: string;
  readonly created_at: string;
  readonly body: string;
  readonly html_url: string;
};

export function createInitialState(): WatcherState {
  return {
    pr: {},
    started_at: null,
    last_seen_head_sha: null,
    retries_by_sha: {},
    seen_issue_comment_ids: [],
    seen_review_comment_ids: [],
    seen_review_ids: [],
    last_snapshot_at: null,
  };
}

// ---------------------------------------------------------------------------
// Runtime guards & boundary parsers
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failSchema(context: string, detail: string): never {
  throw new BabysitSchemaError(`${context}: ${detail}`);
}

function readOptionalString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  failSchema(`${context}.${key}`, "expected a string or null");
}

function readNullableString(record: Record<string, unknown>, key: string, context: string): string | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  failSchema(`${context}.${key}`, "expected a string or null");
}

function readRequiredPositiveInt(record: Record<string, unknown>, key: string, context: string): number {
  const value = record[key];
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  failSchema(`${context}.${key}`, "expected a positive integer");
}

function readNullableInt(record: Record<string, unknown>, key: string, context: string): number | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  failSchema(`${context}.${key}`, "expected an integer or null");
}

function readNullableFiniteNumber(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  failSchema(`${context}.${key}`, "expected a finite number or null");
}

function readNullableId(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number | string | null {
  const value = record[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  failSchema(`${context}.${key}`, "expected a string, integer, or null");
}

function parseOwnerRef(value: unknown, context: string): GhOwnerRef | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) failSchema(context, "expected an owner object or null");
  return {
    login: readOptionalString(value, "login", context),
    name: readOptionalString(value, "name", context),
  };
}

function parseHeadRepositoryOwner(
  value: unknown,
  context: string,
): string | GhOwnerRef | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return parseOwnerRef(value, context);
}

function parseHeadRepository(
  value: unknown,
  context: string,
): string | GhHeadRepository | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (!isRecord(value)) failSchema(context, "expected a repository object, string, or null");
  return {
    name: readOptionalString(value, "name", context),
    owner: parseOwnerRef(value["owner"], `${context}.owner`),
  };
}

function parseUserLogin(value: unknown, context: string): string {
  if (value === undefined || value === null) return "";
  if (!isRecord(value)) failSchema(context, "expected a user object or null");
  return readOptionalString(value, "login", context);
}

/** Validates and normalizes `gh pr view --json ...` output. */
export function parseGhPrViewPayload(raw: unknown): GhPrViewPayload {
  const ctx = "gh pr view";
  if (!isRecord(raw)) failSchema(ctx, "expected a JSON object");

  return {
    number: readRequiredPositiveInt(raw, "number", ctx),
    url: readOptionalString(raw, "url", ctx),
    state: readOptionalString(raw, "state", ctx),
    mergedAt: readNullableString(raw, "mergedAt", ctx),
    closedAt: readNullableString(raw, "closedAt", ctx),
    headRefName: readOptionalString(raw, "headRefName", ctx),
    headRefOid: readOptionalString(raw, "headRefOid", ctx),
    headRepository: parseHeadRepository(raw["headRepository"], `${ctx}.headRepository`),
    headRepositoryOwner: parseHeadRepositoryOwner(
      raw["headRepositoryOwner"],
      `${ctx}.headRepositoryOwner`,
    ),
    mergeable: readOptionalString(raw, "mergeable", ctx),
    mergeStateStatus: readOptionalString(raw, "mergeStateStatus", ctx),
    reviewDecision: readOptionalString(raw, "reviewDecision", ctx),
  };
}

/** Validates and normalizes `gh pr checks --json ...` output. */
export function parseGhPrChecksPayload(raw: unknown): GhPrCheck[] {
  const ctx = "gh pr checks";
  if (raw === null) return [];
  if (!Array.isArray(raw)) failSchema(ctx, "expected a JSON array");

  return raw.map((entry, index) => {
    const itemCtx = `${ctx}[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      name: readOptionalString(entry, "name", itemCtx),
      state: readOptionalString(entry, "state", itemCtx),
      bucket: readOptionalString(entry, "bucket", itemCtx),
      link: readOptionalString(entry, "link", itemCtx),
      workflow: readOptionalString(entry, "workflow", itemCtx),
      event: readOptionalString(entry, "event", itemCtx),
      startedAt: readOptionalString(entry, "startedAt", itemCtx),
      completedAt: readOptionalString(entry, "completedAt", itemCtx),
    };
  });
}

/** Validates and normalizes `gh api repos/.../actions/runs` output. */
export function parseGhActionsRunsPayload(raw: unknown): GhWorkflowRun[] {
  const ctx = "actions/runs";
  if (!isRecord(raw)) failSchema(ctx, "expected a JSON object");
  const runsRaw = raw["workflow_runs"];
  if (runsRaw === undefined || runsRaw === null) return [];
  if (!Array.isArray(runsRaw)) failSchema(`${ctx}.workflow_runs`, "expected an array");

  return runsRaw.map((entry, index) => {
    const itemCtx = `${ctx}.workflow_runs[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      id: readNullableId(entry, "id", itemCtx),
      name: readOptionalString(entry, "name", itemCtx),
      display_title: readOptionalString(entry, "display_title", itemCtx),
      status: readOptionalString(entry, "status", itemCtx),
      conclusion: readOptionalString(entry, "conclusion", itemCtx),
      html_url: readOptionalString(entry, "html_url", itemCtx),
      head_sha: readOptionalString(entry, "head_sha", itemCtx),
    };
  });
}

/** Validates and normalizes `gh api repos/.../actions/runs/{id}/jobs` output. */
export function parseGhRunJobsPayload(raw: unknown): GhWorkflowJob[] {
  const ctx = "actions/runs/jobs";
  if (!isRecord(raw)) failSchema(ctx, "expected a JSON object");
  const jobsRaw = raw["jobs"];
  if (jobsRaw === undefined || jobsRaw === null) return [];
  if (!Array.isArray(jobsRaw)) failSchema(`${ctx}.jobs`, "expected an array");

  return jobsRaw.map((entry, index) => {
    const itemCtx = `${ctx}.jobs[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      id: readNullableId(entry, "id", itemCtx),
      name: readOptionalString(entry, "name", itemCtx),
      status: readOptionalString(entry, "status", itemCtx),
      conclusion: readOptionalString(entry, "conclusion", itemCtx),
      html_url: readOptionalString(entry, "html_url", itemCtx),
    };
  });
}

/** Validates `gh api user` output and extracts the authenticated GitHub login. */
export function parseGhUserPayload(raw: unknown): { readonly login: string } {
  const ctx = "gh api user";
  if (!isRecord(raw)) failSchema(ctx, "expected a JSON object");
  const login = readOptionalString(raw, "login", ctx).trim();
  if (login === "") {
    failSchema(`${ctx}.login`, "expected a non-empty GitHub login");
  }
  return { login };
}

/** Validates a page of `repos/.../issues/{pr}/comments` output. */
export function parseGhIssueCommentsPage(raw: unknown): GhIssueComment[] {
  const ctx = "issues/comments";
  if (!Array.isArray(raw)) failSchema(ctx, "expected a JSON array");
  return raw.map((entry, index) => {
    const itemCtx = `${ctx}[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      id: readNullableId(entry, "id", itemCtx),
      userLogin: parseUserLogin(entry["user"], `${itemCtx}.user`),
      author_association: readOptionalString(entry, "author_association", itemCtx),
      created_at: readOptionalString(entry, "created_at", itemCtx),
      body: readOptionalString(entry, "body", itemCtx),
      html_url: readOptionalString(entry, "html_url", itemCtx),
    };
  });
}

/** Validates a page of `repos/.../pulls/{pr}/comments` output. */
export function parseGhReviewCommentsPage(raw: unknown): GhReviewComment[] {
  const ctx = "pulls/comments";
  if (!Array.isArray(raw)) failSchema(ctx, "expected a JSON array");
  return raw.map((entry, index) => {
    const itemCtx = `${ctx}[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      id: readNullableId(entry, "id", itemCtx),
      pull_request_review_id: readNullableId(entry, "pull_request_review_id", itemCtx),
      userLogin: parseUserLogin(entry["user"], `${itemCtx}.user`),
      author_association: readOptionalString(entry, "author_association", itemCtx),
      created_at: readOptionalString(entry, "created_at", itemCtx),
      body: readOptionalString(entry, "body", itemCtx),
      path: readNullableString(entry, "path", itemCtx),
      line: readNullableInt(entry, "line", itemCtx),
      original_line: readNullableInt(entry, "original_line", itemCtx),
      html_url: readOptionalString(entry, "html_url", itemCtx),
    };
  });
}

/** Validates a page of `repos/.../pulls/{pr}/reviews` output. */
export function parseGhReviewsPage(raw: unknown): GhReview[] {
  const ctx = "pulls/reviews";
  if (!Array.isArray(raw)) failSchema(ctx, "expected a JSON array");
  return raw.map((entry, index) => {
    const itemCtx = `${ctx}[${index}]`;
    if (!isRecord(entry)) failSchema(itemCtx, "expected an object");
    return {
      id: readNullableId(entry, "id", itemCtx),
      userLogin: parseUserLogin(entry["user"], `${itemCtx}.user`),
      author_association: readOptionalString(entry, "author_association", itemCtx),
      state: readOptionalString(entry, "state", itemCtx),
      submitted_at: readOptionalString(entry, "submitted_at", itemCtx),
      created_at: readOptionalString(entry, "created_at", itemCtx),
      body: readOptionalString(entry, "body", itemCtx),
      html_url: readOptionalString(entry, "html_url", itemCtx),
    };
  });
}

function readOptionalStringIdArray(
  record: Record<string, unknown>,
  key: string,
  context: string,
): string[] {
  const value = record[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) failSchema(`${context}.${key}`, "expected an array of strings");
  return value.map((item, index) => {
    if (typeof item !== "string") {
      failSchema(`${context}.${key}[${index}]`, "expected a string");
    }
    return item;
  });
}

function readRetriesBySha(
  record: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, number> {
  const value = record[key];
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) failSchema(`${context}.${key}`, "expected an object mapping SHA to count");

  const result: Record<string, number> = {};
  for (const [sha, count] of Object.entries(value)) {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      failSchema(`${context}.${key}.${sha}`, "expected a non-negative integer");
    }
    result[sha] = count;
  }
  return result;
}

function readStatePrRef(
  record: Record<string, unknown>,
  key: string,
  context: string,
): WatcherState["pr"] {
  const value = record[key];
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) failSchema(`${context}.${key}`, "expected an object");
  if (Object.keys(value).length === 0) return {};

  const repo = value["repo"];
  const number = value["number"];
  if (typeof repo !== "string" || repo.trim() === "") {
    failSchema(`${context}.${key}.repo`, "expected a non-empty string");
  }
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) {
    failSchema(`${context}.${key}.number`, "expected a positive integer");
  }
  return { repo, number };
}

/** Validates persisted watcher state loaded from JSON storage. */
export function parseWatcherState(raw: unknown, sourceLabel: string): WatcherState {
  if (!isRecord(raw)) failSchema(sourceLabel, "state file must contain a JSON object");

  return {
    pr: readStatePrRef(raw, "pr", sourceLabel),
    started_at: readNullableFiniteNumber(raw, "started_at", sourceLabel),
    last_seen_head_sha: readNullableString(raw, "last_seen_head_sha", sourceLabel),
    retries_by_sha: readRetriesBySha(raw, "retries_by_sha", sourceLabel),
    seen_issue_comment_ids: readOptionalStringIdArray(raw, "seen_issue_comment_ids", sourceLabel),
    seen_review_comment_ids: readOptionalStringIdArray(raw, "seen_review_comment_ids", sourceLabel),
    seen_review_ids: readOptionalStringIdArray(raw, "seen_review_ids", sourceLabel),
    last_snapshot_at: readNullableFiniteNumber(raw, "last_snapshot_at", sourceLabel),
  };
}

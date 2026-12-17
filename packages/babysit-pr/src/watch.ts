import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BabysitSchemaError,
  DEFAULT_BOT_KEYWORDS,
  FAILED_RUN_CONCLUSIONS,
  GhCommandError,
  MERGE_BLOCKING_REVIEW_DECISIONS,
  MERGE_CONFLICT_OR_BLOCKING_STATES,
  PENDING_CHECK_STATES,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  createInitialState,
  parseGhActionsRunsPayload,
  parseGhIssueCommentsPage,
  parseGhPrChecksPayload,
  parseGhPrViewPayload,
  parseGhReviewCommentsPage,
  parseGhReviewsPage,
  parseGhRunJobsPayload,
  parseGhUserPayload,
  parseWatcherState,
  type ChecksSummary,
  type Clock,
  type DoctorReport,
  type FailedJob,
  type FailedRun,
  type GhPrCheck,
  type GhPrViewPayload,
  type GhRunner,
  type GhRunOutcome,
  type GhWorkflowJob,
  type GhWorkflowRun,
  type PrInfo,
  type PrTarget,
  type RecommendedAction,
  type ReviewItem,
  type RetryFailedResult,
  type Sleeper,
  type StateLoadResult,
  type StateStore,
  type WatchEvent,
  type WatchRunOptions,
  type WatcherDeps,
  type WatcherSnapshot,
  type WatcherState,
} from "./types";

const PR_VIEW_FIELDS =
  "number,url,state,mergedAt,closedAt,headRefName,headRefOid," +
  "headRepository,headRepositoryOwner,mergeable,mergeStateStatus,reviewDecision";

const CHECKS_FIELDS = "name,state,bucket,link,workflow,event,startedAt,completedAt";

const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const SEMVER_PATTERN = /(\d+\.\d+\.\d+)/;

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/** Validates a GitHub `OWNER/REPO` slug. */
export function isValidRepoSlug(repo: string): boolean {
  return REPO_SLUG_PATTERN.test(repo);
}

/** Parses `--pr` into a validated discriminated target. */
export function parsePrSpec(prSpec: string): PrTarget {
  if (prSpec === "auto") return { kind: "auto" };
  if (POSITIVE_INT_PATTERN.test(prSpec)) {
    return { kind: "number", value: prSpec };
  }
  try {
    const parsed = new URL(prSpec);
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    if (isHttp && parsed.host !== "" && parsed.pathname.includes("/pull/")) {
      return { kind: "url", value: prSpec };
    }
  } catch {
    // Fall through to unified error message below.
  }
  throw new Error("--pr must be 'auto', a positive PR number, or a PR URL");
}

/** Parses comma-separated or repeated `--bot-keywords` values, defaulting to `codex,github-actions`. */
export function normalizeBotKeywords(rawValues: readonly string[]): string[] {
  if (rawValues.length === 0) return [...DEFAULT_BOT_KEYWORDS];

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(",")) {
      const keyword = part.trim().toLowerCase();
      if (keyword === "") continue;
      if (!seen.has(keyword)) {
        seen.add(keyword);
        normalized.push(keyword);
      }
    }
  }
  if (normalized.length === 0) {
    throw new Error("--bot-keywords must include at least one non-empty keyword");
  }
  return normalized;
}

/** Extracts `owner/repo` from a GitHub PR URL path. */
export function extractRepoFromPrUrl(prUrl: string): string | undefined {
  if (prUrl === "") return undefined;
  try {
    const parsed = new URL(prUrl);
    const parts = parsed.pathname.split("/").filter((part) => part !== "");
    const owner = parts[0];
    const repo = parts[1];
    if (parts.length >= 4 && parts[2] === "pull" && owner && repo) {
      return `${owner}/${repo}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Extracts `owner/repo` fallback metadata from a `gh pr view` payload. */
export function extractRepoFromPrView(data: GhPrViewPayload): string | undefined {
  let owner: string | undefined;
  let name: string | undefined;

  if (typeof data.headRepositoryOwner === "string") {
    owner = data.headRepositoryOwner || undefined;
  } else if (data.headRepositoryOwner !== null) {
    owner =
      (data.headRepositoryOwner.login || data.headRepositoryOwner.name) || undefined;
  }

  if (typeof data.headRepository === "string") {
    name = data.headRepository || undefined;
  } else if (data.headRepository !== null) {
    name = data.headRepository.name || undefined;
    if (!owner && data.headRepository.owner !== null) {
      owner =
        (data.headRepository.owner.login || data.headRepository.owner.name) ||
        undefined;
    }
  }

  if (owner && name) return `${owner}/${name}`;
  return undefined;
}

/** Returns the default agent-neutral state file path for a PR. */
export function defaultStateFileFor(pr: Pick<PrInfo, "repo" | "number">): string {
  const repoSlug = pr.repo.replaceAll("/", "-").replace(/[^A-Za-z0-9_.-]+/g, "-");
  return join(tmpdir(), `astack-babysit-pr-${repoSlug}-pr${pr.number}.json`);
}

/** Default `GhRunner` backed by `Bun.spawn(["gh", ...])`. */
export function createDefaultGhRunner(): GhRunner {
  return {
    async run(args: readonly string[]): Promise<GhRunOutcome> {
      try {
        const proc = Bun.spawn(["gh", ...args], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { kind: "exited", exitCode, stdout, stderr };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { kind: "spawn-error", message };
      }
    },
  };
}

/** Default `StateStore` persisting validated JSON files via atomic temp-file replacement. */
export function createDefaultStateStore(): StateStore {
  return {
    async load(statePath: string): Promise<StateLoadResult> {
      let rawText: string;
      try {
        rawText = await readFile(statePath, "utf8");
      } catch (error) {
        if (isMissingFileError(error)) {
          return { state: createInitialState(), fresh: true };
        }
        throw error;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new BabysitSchemaError(`State file is not valid JSON: ${statePath}`);
      }
      return { state: parseWatcherState(parsed, statePath), fresh: false };
    },

    async save(statePath: string, state: WatcherState): Promise<void> {
      const parentDir = dirname(statePath);
      await mkdir(parentDir, { recursive: true });
      const payload = `${JSON.stringify(state, null, 2)}\n`;
      const tmpPath = join(
        parentDir,
        `.babysit-pr-${process.pid}-${crypto.randomUUID()}.tmp`,
      );
      try {
        await writeFile(tmpPath, payload, "utf8");
        await rename(tmpPath, statePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    },
  };
}

/** Default wall-clock implementation returning Unix epoch seconds. */
export function createDefaultClock(): Clock {
  return {
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
}

/** Default cancellable sleeper backed by `setTimeout`. */
export function createDefaultSleeper(): Sleeper {
  return {
    async sleepSeconds(seconds: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return;
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, seconds * 1000);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/** Creates the production dependency bundle. */
export function createDefaultDeps(): WatcherDeps {
  return {
    gh: createDefaultGhRunner(),
    stateStore: createDefaultStateStore(),
    clock: createDefaultClock(),
    sleeper: createDefaultSleeper(),
  };
}

function formatGhError(cmd: readonly string[], stdout: string, stderr: string): string {
  const parts = [`GitHub CLI command failed: gh ${cmd.join(" ")}`];
  const out = stdout.trim();
  const err = stderr.trim();
  if (out !== "") parts.push(`stdout: ${out}`);
  if (err !== "") parts.push(`stderr: ${err}`);
  return parts.join("\n");
}

/** Runs `gh` and returns stdout, omitting `-R` on `gh api` calls. */
export async function ghText(
  gh: GhRunner,
  args: readonly string[],
  repo?: string,
): Promise<string> {
  const cmd: string[] = [];
  // `gh api` does not accept `-R/--repo` on all gh versions. Endpoints passed
  // here already embed `repos/{owner}/{repo}/...`.
  if (repo !== undefined && args[0] !== "api") {
    cmd.push("-R", repo);
  }
  cmd.push(...args);

  const outcome = await gh.run(cmd);
  if (outcome.kind === "spawn-error") {
    throw new GhCommandError(`\`gh\` command not found: ${outcome.message}`);
  }
  if (outcome.exitCode !== 0) {
    throw new GhCommandError(formatGhError(cmd, outcome.stdout, outcome.stderr));
  }
  return outcome.stdout;
}

/** Runs `gh` and parses stdout as `unknown` JSON (`null` when stdout is empty). */
export async function ghJson(
  gh: GhRunner,
  args: readonly string[],
  repo?: string,
): Promise<unknown> {
  const raw = (await ghText(gh, args, repo)).trim();
  if (raw === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    throw new GhCommandError(`Failed to parse JSON from gh output for ${args.join(" ")}`);
  }
}

/** Checks `gh --version` and returns a structured status report. */
export async function checkGhDoctor(gh: GhRunner): Promise<DoctorReport> {
  const outcome = await gh.run(["--version"]);
  if (outcome.kind === "spawn-error") {
    return {
      ok: false,
      gh: {
        available: false,
        version: null,
        raw: null,
        error: `gh CLI not found: ${outcome.message}`,
      },
    };
  }
  if (outcome.exitCode !== 0) {
    const detail =
      outcome.stderr.trim() || outcome.stdout.trim() || `exit code ${outcome.exitCode}`;
    return {
      ok: false,
      gh: {
        available: false,
        version: null,
        raw: null,
        error: `gh --version failed: ${detail}`,
      },
    };
  }

  const rawLine =
    outcome.stdout.trim().split(/\r?\n/)[0]?.trim() ||
    outcome.stderr.trim().split(/\r?\n/)[0]?.trim() ||
    "";
  if (rawLine === "") {
    return {
      ok: false,
      gh: {
        available: false,
        version: null,
        raw: null,
        error: "gh --version returned empty output",
      },
    };
  }

  const versionMatch = SEMVER_PATTERN.exec(rawLine);
  return {
    ok: true,
    gh: {
      available: true,
      version: versionMatch?.[1] ?? null,
      raw: rawLine,
    },
  };
}

/** Resolves PR metadata from `gh pr view`. */
export async function resolvePr(
  gh: GhRunner,
  prTarget: PrTarget,
  repoOverride?: string,
): Promise<PrInfo> {
  const cmd = ["pr", "view"];
  if (prTarget.kind !== "auto") cmd.push(prTarget.value);
  cmd.push("--json", PR_VIEW_FIELDS);

  const raw = await ghJson(gh, cmd, repoOverride);
  const data = parseGhPrViewPayload(raw);

  const repo =
    repoOverride ??
    extractRepoFromPrUrl(data.url) ??
    extractRepoFromPrView(data);
  if (!repo) {
    throw new GhCommandError("Unable to determine OWNER/REPO for the PR");
  }

  const upperState = data.state.toUpperCase();
  const merged = Boolean(data.mergedAt) || upperState === "MERGED";
  const closed = Boolean(data.closedAt) || upperState === "CLOSED" || merged;

  return {
    number: data.number,
    url: data.url,
    repo,
    head_sha: data.headRefOid,
    head_branch: data.headRefName,
    state: data.state,
    merged,
    closed,
    mergeable: data.mergeable,
    merge_state_status: data.mergeStateStatus,
    review_decision: data.reviewDecision,
  };
}

/** Fetches PR checks from `gh pr checks`. */
export async function getPrChecks(
  gh: GhRunner,
  prTarget: PrTarget,
  repo: string,
): Promise<GhPrCheck[]> {
  const cmd = ["pr", "checks"];
  if (prTarget.kind !== "auto") cmd.push(prTarget.value);
  cmd.push("--json", CHECKS_FIELDS);

  const raw = await ghJson(gh, cmd, repo);
  return parseGhPrChecksPayload(raw);
}

/** Returns true when a check bucket or state indicates an in-flight check. */
export function isPendingCheck(check: GhPrCheck): boolean {
  const bucket = check.bucket.toLowerCase();
  const state = check.state.toUpperCase();
  return bucket === "pending" || PENDING_CHECK_STATES.has(state);
}

/** Aggregates pass, fail, pending, and terminal state across PR checks. */
export function summarizeChecks(checks: readonly GhPrCheck[]): ChecksSummary {
  let pendingCount = 0;
  let failedCount = 0;
  let passedCount = 0;

  for (const check of checks) {
    const bucket = check.bucket.toLowerCase();
    if (isPendingCheck(check)) pendingCount += 1;
    if (bucket === "fail") failedCount += 1;
    if (bucket === "pass") passedCount += 1;
  }

  return {
    pending_count: pendingCount,
    failed_count: failedCount,
    passed_count: passedCount,
    all_terminal: pendingCount === 0,
  };
}

/** Fetches workflow runs associated with a head commit SHA. */
export async function getWorkflowRunsForSha(
  gh: GhRunner,
  repo: string,
  headSha: string,
): Promise<GhWorkflowRun[]> {
  const endpoint = `repos/${repo}/actions/runs`;
  const raw = await ghJson(
    gh,
    ["api", endpoint, "-X", "GET", "-f", `head_sha=${headSha}`, "-f", "per_page=100"],
    repo,
  );
  return parseGhActionsRunsPayload(raw);
}

/** Extracts sorted failed workflow runs matching `headSha`. */
export function failedRunsFromWorkflowRuns(
  runs: readonly GhWorkflowRun[],
  headSha: string,
): FailedRun[] {
  const failedRuns: FailedRun[] = [];
  for (const run of runs) {
    if (run.head_sha !== headSha) continue;
    if (!FAILED_RUN_CONCLUSIONS.has(run.conclusion)) continue;
    failedRuns.push({
      run_id: run.id,
      workflow_name: run.name || run.display_title || "",
      status: run.status,
      conclusion: run.conclusion,
      html_url: run.html_url,
    });
  }
  failedRuns.sort(
    (left, right) =>
      compareStrings(left.workflow_name, right.workflow_name) ||
      compareStrings(String(left.run_id ?? ""), String(right.run_id ?? "")),
  );
  return failedRuns;
}

/** Fetches jobs for a single workflow run. */
export async function getJobsForRun(
  gh: GhRunner,
  repo: string,
  runId: number | string,
): Promise<GhWorkflowJob[]> {
  const endpoint = `repos/${repo}/actions/runs/${runId}/jobs`;
  const raw = await ghJson(
    gh,
    ["api", endpoint, "-X", "GET", "-f", "per_page=100"],
    repo,
  );
  return parseGhRunJobsPayload(raw);
}

/** Extracts failed jobs from matching workflow runs, including still-running workflows. */
export async function failedJobsFromWorkflowRuns(
  gh: GhRunner,
  repo: string,
  runs: readonly GhWorkflowRun[],
  headSha: string,
): Promise<FailedJob[]> {
  const failedJobs: FailedJob[] = [];

  for (const run of runs) {
    if (run.head_sha !== headSha) continue;
    if (run.id === null || run.id === "") continue;
    if (
      run.status.toLowerCase() === "completed" &&
      !FAILED_RUN_CONCLUSIONS.has(run.conclusion)
    ) {
      continue;
    }

    const jobs = await getJobsForRun(gh, repo, run.id);
    for (const job of jobs) {
      if (!FAILED_RUN_CONCLUSIONS.has(job.conclusion)) continue;
      const logsEndpoint =
        job.id !== null && job.id !== ""
          ? `repos/${repo}/actions/jobs/${job.id}/logs`
          : null;
      failedJobs.push({
        run_id: run.id,
        workflow_name: run.name || run.display_title || "",
        run_status: run.status,
        run_conclusion: run.conclusion,
        job_id: job.id,
        job_name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        html_url: job.html_url,
        logs_endpoint: logsEndpoint,
      });
    }
  }

  failedJobs.sort(
    (left, right) =>
      compareStrings(left.workflow_name, right.workflow_name) ||
      compareStrings(left.job_name, right.job_name) ||
      compareStrings(String(left.job_id ?? ""), String(right.job_id ?? "")),
  );
  return failedJobs;
}

/** Resolves the authenticated GitHub CLI login via `gh api user`. */
export async function getAuthenticatedLogin(gh: GhRunner): Promise<string> {
  const raw = await ghJson(gh, ["api", "user"]);
  return parseGhUserPayload(raw).login;
}

/** Paginates a list endpoint on `gh api` using explicit `per_page` and `page` query params. */
export async function ghApiListPaginated<T>(
  gh: GhRunner,
  endpoint: string,
  parsePage: (raw: unknown) => T[],
  repo?: string,
  perPage = 100,
): Promise<T[]> {
  const items: T[] = [];
  let page = 1;
  while (true) {
    const sep = endpoint.includes("?") ? "&" : "?";
    const pageEndpoint = `${endpoint}${sep}per_page=${perPage}&page=${page}`;
    const payload = await ghJson(gh, ["api", pageEndpoint], repo);
    if (payload === null) break;
    const parsedPage = parsePage(payload);
    items.push(...parsedPage);
    if (parsedPage.length < perPage) break;
    page += 1;
  }
  return items;
}

export function isBotLogin(login: string): boolean {
  return login !== "" && login.endsWith("[bot]");
}

export function isActionableReviewBotLogin(
  login: string,
  botKeywords: readonly string[] = DEFAULT_BOT_KEYWORDS,
): boolean {
  if (!isBotLogin(login)) return false;
  const lowerLogin = login.toLowerCase();
  return botKeywords.some((keyword) => lowerLogin.includes(keyword.toLowerCase()));
}

export function isTrustedHumanReviewAuthor(
  item: Pick<ReviewItem, "author" | "author_association">,
  authenticatedLogin?: string,
): boolean {
  if (item.author === "") return false;
  if (authenticatedLogin && item.author === authenticatedLogin) return true;
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(item.author_association.toUpperCase());
}

/** Fetches newly published PR comments and reviews while keeping `PENDING` items unseen. */
export async function fetchNewReviewItems(options: {
  readonly gh: GhRunner;
  readonly pr: PrInfo;
  readonly state: WatcherState;
  readonly authenticatedLogin?: string;
  readonly botKeywords?: readonly string[];
}): Promise<ReviewItem[]> {
  const { gh, pr, state, authenticatedLogin } = options;
  const botKeywords = options.botKeywords ?? DEFAULT_BOT_KEYWORDS;

  const issueEndpoint = `repos/${pr.repo}/issues/${pr.number}/comments`;
  const reviewCommentEndpoint = `repos/${pr.repo}/pulls/${pr.number}/comments`;
  const reviewEndpoint = `repos/${pr.repo}/pulls/${pr.number}/reviews`;

  const issuePayload = await ghApiListPaginated(
    gh,
    issueEndpoint,
    parseGhIssueCommentsPage,
    pr.repo,
  );
  const reviewCommentPayload = await ghApiListPaginated(
    gh,
    reviewCommentEndpoint,
    parseGhReviewCommentsPage,
    pr.repo,
  );
  const reviewPayload = await ghApiListPaginated(
    gh,
    reviewEndpoint,
    parseGhReviewsPage,
    pr.repo,
  );

  const reviewStates = new Map<string, string>();
  const pendingReviewIds = new Set<string>();
  for (const review of reviewPayload) {
    if (review.id === null || review.id === "") continue;
    const id = String(review.id);
    const upperState = review.state.toUpperCase();
    reviewStates.set(id, upperState);
    if (upperState === "PENDING") pendingReviewIds.add(id);
  }

  const pendingReviewCommentIds = new Set<string>();
  for (const comment of reviewCommentPayload) {
    if (comment.id === null || comment.id === "") continue;
    const parentId =
      comment.pull_request_review_id === null
        ? ""
        : String(comment.pull_request_review_id);
    if (pendingReviewIds.has(parentId)) {
      pendingReviewCommentIds.add(String(comment.id));
    }
  }

  const issueItems: ReviewItem[] = issuePayload.map((item) => ({
    kind: "issue_comment",
    id: item.id === null ? "" : String(item.id),
    author: item.userLogin,
    author_association: item.author_association,
    created_at: item.created_at,
    body: item.body,
    path: null,
    line: null,
    url: item.html_url,
  }));

  const reviewCommentItems: ReviewItem[] = [];
  for (const item of reviewCommentPayload) {
    const reviewId =
      item.pull_request_review_id === null ? "" : String(item.pull_request_review_id);
    if (reviewStates.get(reviewId) === "PENDING") continue;
    reviewCommentItems.push({
      kind: "review_comment",
      id: item.id === null ? "" : String(item.id),
      author: item.userLogin,
      author_association: item.author_association,
      created_at: item.created_at,
      body: item.body,
      path: item.path,
      line: item.line ?? item.original_line,
      url: item.html_url,
    });
  }

  const reviewItems: ReviewItem[] = [];
  for (const item of reviewPayload) {
    if (item.state.toUpperCase() === "PENDING") continue;
    reviewItems.push({
      kind: "review",
      id: item.id === null ? "" : String(item.id),
      author: item.userLogin,
      author_association: item.author_association,
      created_at: item.submitted_at || item.created_at || "",
      body: item.body,
      path: null,
      line: null,
      url: item.html_url,
    });
  }

  const seenIssue = new Set<string>(state.seen_issue_comment_ids);
  const seenReviewComment = new Set<string>(state.seen_review_comment_ids);
  const seenReview = new Set<string>(state.seen_review_ids);
  for (const id of pendingReviewCommentIds) seenReviewComment.delete(id);
  for (const id of pendingReviewIds) seenReview.delete(id);

  const newItems: ReviewItem[] = [];
  for (const item of [...issueItems, ...reviewCommentItems, ...reviewItems]) {
    if (item.id === "" || item.author === "") continue;
    if (isBotLogin(item.author)) {
      if (!isActionableReviewBotLogin(item.author, botKeywords)) continue;
    } else if (!isTrustedHumanReviewAuthor(item, authenticatedLogin)) {
      continue;
    }

    if (item.kind === "issue_comment" && seenIssue.has(item.id)) continue;
    if (item.kind === "review_comment" && seenReviewComment.has(item.id)) continue;
    if (item.kind === "review" && seenReview.has(item.id)) continue;

    newItems.push(item);
    switch (item.kind) {
      case "issue_comment":
        seenIssue.add(item.id);
        break;
      case "review_comment":
        seenReviewComment.add(item.id);
        break;
      case "review":
        seenReview.add(item.id);
        break;
      default: {
        const _exhaustive: never = item.kind;
        return _exhaustive;
      }
    }
  }

  newItems.sort(
    (left, right) =>
      compareStrings(left.created_at, right.created_at) ||
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.id, right.id),
  );
  state.seen_issue_comment_ids = [...seenIssue].sort(compareStrings);
  state.seen_review_comment_ids = [...seenReviewComment].sort(compareStrings);
  state.seen_review_ids = [...seenReview].sort(compareStrings);
  return newItems;
}

function currentRetryCount(state: WatcherState, headSha: string): number {
  return state.retries_by_sha[headSha] ?? 0;
}

function uniqueActions(actions: readonly RecommendedAction[]): RecommendedAction[] {
  const seen = new Set<RecommendedAction>();
  const result: RecommendedAction[] = [];
  for (const action of actions) {
    if (!seen.has(action)) {
      seen.add(action);
      result.push(action);
    }
  }
  return result;
}

/** Returns true when CI is terminal and green, mergeable is clear, and no new reviews await action. */
export function isPrReadyToMerge(
  pr: PrInfo,
  checksSummary: ChecksSummary,
  newReviewItems: readonly ReviewItem[],
): boolean {
  if (pr.closed || pr.merged) return false;
  if (!checksSummary.all_terminal) return false;
  if (checksSummary.failed_count > 0 || checksSummary.pending_count > 0) return false;
  if (newReviewItems.length > 0) return false;
  if (pr.mergeable.toUpperCase() !== "MERGEABLE") return false;
  if (MERGE_CONFLICT_OR_BLOCKING_STATES.has(pr.merge_state_status.toUpperCase())) return false;
  if (MERGE_BLOCKING_REVIEW_DECISIONS.has(pr.review_decision.toUpperCase())) return false;
  return true;
}

/** Computes prioritized recommended actions for the current snapshot. */
export function recommendActions(options: {
  readonly pr: PrInfo;
  readonly checksSummary: ChecksSummary;
  readonly failedRuns: readonly FailedRun[];
  readonly failedJobs: readonly FailedJob[];
  readonly newReviewItems: readonly ReviewItem[];
  readonly retriesUsed: number;
  readonly maxRetries: number;
}): RecommendedAction[] {
  const {
    pr,
    checksSummary,
    failedRuns,
    failedJobs,
    newReviewItems,
    retriesUsed,
    maxRetries,
  } = options;
  const actions: RecommendedAction[] = [];

  if (pr.closed || pr.merged) {
    if (newReviewItems.length > 0) actions.push("process_review_comment");
    actions.push("stop_pr_closed");
    return uniqueActions(actions);
  }

  if (isPrReadyToMerge(pr, checksSummary, newReviewItems)) {
    actions.push("ready_to_merge");
    return uniqueActions(actions);
  }

  if (newReviewItems.length > 0) actions.push("process_review_comment");

  const hasFailedPrChecks = checksSummary.failed_count > 0 || failedJobs.length > 0;
  if (hasFailedPrChecks) {
    if (checksSummary.all_terminal && retriesUsed >= maxRetries) {
      actions.push("stop_exhausted_retries");
    } else {
      actions.push("diagnose_ci_failure");
      if (checksSummary.all_terminal && failedRuns.length > 0 && retriesUsed < maxRetries) {
        actions.push("retry_failed_checks");
      }
    }
  }

  if (actions.length === 0) actions.push("idle");
  return uniqueActions(actions);
}

/** Collects one full PR, review, and CI snapshot and persists updated watcher state. */
export async function collectSnapshot(
  options: WatchRunOptions,
  deps: WatcherDeps,
): Promise<{ readonly snapshot: WatcherSnapshot; readonly stateFile: string }> {
  const pr = await resolvePr(deps.gh, options.prTarget, options.repo);
  const statePath = options.stateFile ?? defaultStateFileFor(pr);
  const { state } = await deps.stateStore.load(statePath);

  if (state.started_at === null) {
    state.started_at = deps.clock.nowSeconds();
  }

  const authenticatedLogin = await getAuthenticatedLogin(deps.gh);
  // Surface review feedback before CI checks and workflow runs so new comments
  // stay visible even when CI actions are also pending.
  const newReviewItems = await fetchNewReviewItems({
    gh: deps.gh,
    pr,
    state,
    authenticatedLogin,
    botKeywords: options.botKeywords,
  });

  // Reuse the concrete PR number once resolved so `gh pr checks -R <repo>` works after `--pr auto`.
  const concreteTarget: PrTarget = { kind: "number", value: String(pr.number) };
  const checks = await getPrChecks(deps.gh, concreteTarget, pr.repo);
  const checksSummary = summarizeChecks(checks);
  const workflowRuns = await getWorkflowRunsForSha(deps.gh, pr.repo, pr.head_sha);
  const failedRuns = failedRunsFromWorkflowRuns(workflowRuns, pr.head_sha);
  const failedJobs = await failedJobsFromWorkflowRuns(
    deps.gh,
    pr.repo,
    workflowRuns,
    pr.head_sha,
  );

  const retriesUsed = currentRetryCount(state, pr.head_sha);
  const actions = recommendActions({
    pr,
    checksSummary,
    failedRuns,
    failedJobs,
    newReviewItems,
    retriesUsed,
    maxRetries: options.maxFlakyRetries,
  });

  state.pr = { repo: pr.repo, number: pr.number };
  state.last_seen_head_sha = pr.head_sha;
  state.last_snapshot_at = deps.clock.nowSeconds();
  await deps.stateStore.save(statePath, state);

  const snapshot: WatcherSnapshot = {
    pr,
    checks: checksSummary,
    failed_runs: failedRuns,
    failed_jobs: failedJobs,
    new_review_items: newReviewItems,
    actions,
    retry_state: {
      current_sha_retries_used: retriesUsed,
      max_flaky_retries: options.maxFlakyRetries,
    },
  };
  return { snapshot, stateFile: statePath };
}

/** Reruns failed jobs for terminal failed workflow runs when retry budget remains. */
export async function retryFailedNow(
  options: WatchRunOptions,
  deps: WatcherDeps,
): Promise<RetryFailedResult> {
  const { snapshot, stateFile } = await collectSnapshot(options, deps);
  const { pr, checks, failed_runs: failedRuns, retry_state: retryState } = snapshot;

  const skip = (reason: RetryFailedResult["reason"]): RetryFailedResult => ({
    snapshot,
    state_file: stateFile,
    rerun_attempted: false,
    rerun_count: 0,
    rerun_run_ids: [],
    reason,
  });

  if (pr.closed || pr.merged) return skip("pr_closed");
  if (checks.failed_count <= 0) return skip("no_failed_pr_checks");
  if (failedRuns.length === 0) return skip("no_failed_runs");
  if (!checks.all_terminal) return skip("checks_still_pending");
  if (retryState.current_sha_retries_used >= retryState.max_flaky_retries) {
    return skip("retry_budget_exhausted");
  }

  const rerunRunIds: (number | string)[] = [];
  for (const run of failedRuns) {
    if (run.run_id === null || run.run_id === "") continue;
    await ghText(deps.gh, ["run", "rerun", String(run.run_id), "--failed"], pr.repo);
    rerunRunIds.push(run.run_id);
  }

  if (rerunRunIds.length === 0) return skip("failed_runs_missing_ids");

  const { state } = await deps.stateStore.load(stateFile);
  const nextCount = currentRetryCount(state, pr.head_sha) + 1;
  state.retries_by_sha[pr.head_sha] = nextCount;
  state.last_snapshot_at = deps.clock.nowSeconds();
  await deps.stateStore.save(stateFile, state);

  return {
    snapshot,
    state_file: stateFile,
    rerun_attempted: true,
    rerun_count: rerunRunIds.length,
    rerun_run_ids: rerunRunIds,
    reason: "rerun_triggered",
  };
}

/** Polls snapshots continuously and emits JSONL events until a terminal stop condition or abort. */
export async function runWatch(
  options: WatchRunOptions,
  deps: WatcherDeps,
  onEvent: (event: WatchEvent) => void,
  signal?: AbortSignal,
): Promise<number> {
  while (!signal?.aborted) {
    const { snapshot, stateFile } = await collectSnapshot(options, deps);
    onEvent({
      event: "snapshot",
      payload: {
        snapshot,
        state_file: stateFile,
        next_poll_seconds: options.pollSeconds,
      },
    });

    const actions = new Set(snapshot.actions);
    if (actions.has("stop_pr_closed") || actions.has("stop_exhausted_retries")) {
      onEvent({
        event: "stop",
        payload: {
          actions: snapshot.actions,
          pr: snapshot.pr,
        },
      });
      return 0;
    }

    await deps.sleeper.sleepSeconds(options.pollSeconds, signal);
  }
  return 0;
}

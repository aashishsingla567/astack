import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { executeCli, parseCliArgs } from "./cli";
import {
  createInitialState,
  parseGhReviewsPage,
  type ChecksSummary,
  type Clock,
  type GhRunOutcome,
  type GhRunner,
  type PrInfo,
  type PrTarget,
  type RetryReason,
  type Sleeper,
  type StateStore,
  type WatchEvent,
  type WatcherDeps,
  type WatcherState,
} from "./types";
import {
  collectSnapshot,
  createDefaultStateStore,
  defaultStateFileFor,
  failedJobsFromWorkflowRuns,
  fetchNewReviewItems,
  ghApiListPaginated,
  recommendActions,
  retryFailedNow,
  runWatch,
} from "./watch";

function samplePr(overrides?: Partial<PrInfo>): PrInfo {
  return {
    number: 123,
    url: "https://github.com/acme/widgets/pull/123",
    repo: "acme/widgets",
    head_sha: "abc123",
    head_branch: "feature",
    state: "OPEN",
    merged: false,
    closed: false,
    mergeable: "MERGEABLE",
    merge_state_status: "CLEAN",
    review_decision: "",
    ...overrides,
  };
}

function sampleChecks(overrides?: Partial<ChecksSummary>): ChecksSummary {
  return {
    pending_count: 0,
    failed_count: 0,
    passed_count: 12,
    all_terminal: true,
    ...overrides,
  };
}

function createMemoryStateStore(initial?: Record<string, WatcherState>): {
  readonly store: StateStore;
  readonly savedPaths: string[];
  readonly states: Map<string, WatcherState>;
} {
  const states = new Map<string, WatcherState>(Object.entries(initial ?? {}));
  const savedPaths: string[] = [];
  return {
    savedPaths,
    states,
    store: {
      async load(statePath: string) {
        const existing = states.get(statePath);
        if (existing === undefined) {
          return { state: createInitialState(), fresh: true };
        }
        return { state: structuredClone(existing), fresh: false };
      },
      async save(statePath: string, state: WatcherState) {
        savedPaths.push(statePath);
        states.set(statePath, structuredClone(state));
      },
    },
  };
}

function createFakeClock(startSeconds = 1_700_000_000): Clock {
  let current = startSeconds;
  return {
    nowSeconds: () => {
      current += 1;
      return current;
    },
  };
}

function createNoopSleeper(): Sleeper {
  return {
    async sleepSeconds() {},
  };
}

type GhHandler = (args: readonly string[], callIndex: number) => GhRunOutcome;

function createMockGhRunner(handler: GhHandler): {
  readonly gh: GhRunner;
  readonly calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    gh: {
      async run(args: readonly string[]) {
        calls.push([...args]);
        return handler(args, calls.length - 1);
      },
    },
  };
}

function okJson(payload: unknown): GhRunOutcome {
  return {
    kind: "exited",
    exitCode: 0,
    stdout: `${JSON.stringify(payload)}\n`,
    stderr: "",
  };
}

function findCommandPayload(
  args: readonly string[],
  routes: {
    readonly prView?: unknown;
    readonly user?: unknown;
    readonly issueComments?: unknown;
    readonly reviewComments?: unknown;
    readonly reviews?: unknown;
    readonly prChecks?: unknown;
    readonly workflowRuns?: unknown;
    readonly runJobs?: Record<string, unknown>;
    readonly rerun?: GhRunOutcome;
  },
): GhRunOutcome {
  if (args[0] === "--version") {
    return {
      kind: "exited",
      exitCode: 0,
      stdout: "gh version 2.102.0 (2026-09-30)\n",
      stderr: "",
    };
  }
  const hasRepoFlag = args[0] === "-R";
  const subArgs = hasRepoFlag ? args.slice(2) : args;

  if (subArgs[0] === "pr" && subArgs[1] === "view") {
    return okJson(
      routes.prView ?? {
        number: 123,
        url: "https://github.com/acme/widgets/pull/123",
        state: "OPEN",
        mergedAt: null,
        closedAt: null,
        headRefName: "feature",
        headRefOid: "abc123",
        headRepository: { name: "widgets", owner: { login: "acme" } },
        headRepositoryOwner: { login: "acme" },
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
      },
    );
  }
  if (subArgs[0] === "pr" && subArgs[1] === "checks") {
    return okJson(routes.prChecks ?? []);
  }
  if (subArgs[0] === "run" && subArgs[1] === "rerun") {
    return routes.rerun ?? { kind: "exited", exitCode: 0, stdout: "", stderr: "" };
  }
  if (subArgs[0] === "api") {
    const endpoint = subArgs[1] ?? "";
    if (endpoint === "user") {
      return okJson(routes.user ?? { login: "octocat" });
    }
    if (endpoint.includes("/issues/") && endpoint.includes("/comments")) {
      return okJson(routes.issueComments ?? []);
    }
    if (endpoint.includes("/pulls/") && endpoint.includes("/comments")) {
      return okJson(routes.reviewComments ?? []);
    }
    if (endpoint.includes("/pulls/") && endpoint.includes("/reviews")) {
      return okJson(routes.reviews ?? []);
    }
    if (endpoint.includes("/actions/runs/") && endpoint.includes("/jobs")) {
      const match = /\/actions\/runs\/([^/]+)\/jobs/.exec(endpoint);
      const runId = match?.[1] ?? "";
      return okJson(routes.runJobs?.[runId] ?? { jobs: [] });
    }
    if (endpoint.includes("/actions/runs")) {
      return okJson(routes.workflowRuns ?? { workflow_runs: [] });
    }
  }
  return {
    kind: "exited",
    exitCode: 1,
    stdout: "",
    stderr: `unhandled command: gh ${args.join(" ")}`,
  };
}

function makeDeps(
  gh: GhRunner,
  overrides?: Partial<Omit<WatcherDeps, "gh">>,
): WatcherDeps {
  return {
    gh,
    stateStore: overrides?.stateStore ?? createMemoryStateStore().store,
    clock: overrides?.clock ?? createFakeClock(),
    sleeper: overrides?.sleeper ?? createNoopSleeper(),
  };
}

describe("collectSnapshot & command wiring", () => {
  test("fetches review items before CI checks and workflow runs, and omits -R for gh api", async () => {
    const { gh, calls } = createMockGhRunner((args) => findCommandPayload(args, {}));
    const deps = makeDeps(gh);

    const { snapshot, stateFile } = await collectSnapshot(
      {
        prTarget: { kind: "auto" },
        pollSeconds: 30,
        maxFlakyRetries: 3,
        stateFile: "/tmp/test-state.json",
        botKeywords: ["codex", "github-actions"],
        json: true,
      },
      deps,
    );

    expect(stateFile).toBe("/tmp/test-state.json");
    expect(snapshot.actions).toEqual(["ready_to_merge"]);

    const summaryOrder = calls.map((args) => args.join(" "));
    const issueIdx = summaryOrder.findIndex((cmd) => cmd.includes("/issues/123/comments"));
    const checksIdx = summaryOrder.findIndex((cmd) => cmd.includes("pr checks 123"));
    const runsIdx = summaryOrder.findIndex((cmd) => cmd.includes("/actions/runs"));

    expect(issueIdx).toBeGreaterThan(-1);
    expect(checksIdx).toBeGreaterThan(issueIdx);
    expect(runsIdx).toBeGreaterThan(issueIdx);

    // Every `gh api` invocation must omit `-R`, whereas `pr checks` passes `-R acme/widgets`.
    for (const call of calls) {
      if (call.includes("api")) {
        expect(call[0]).toBe("api");
      }
      if (call.includes("checks")) {
        expect(call.slice(0, 2)).toEqual(["-R", "acme/widgets"]);
      }
    }
  });

  test("defaultStateFileFor uses agent-neutral astack prefix", () => {
    const path = defaultStateFileFor({ repo: "acme/widgets", number: 42 });
    expect(basename(path)).toBe("astack-babysit-pr-acme-widgets-pr42.json");
  });
});

describe("action prioritization & mergeability blocking states", () => {
  test("prioritizes review comments ahead of CI diagnosis and flaky retries", () => {
    const actions = recommendActions({
      pr: samplePr(),
      checksSummary: sampleChecks({ failed_count: 1 }),
      failedRuns: [
        {
          run_id: 99,
          workflow_name: "CI",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/acme/widgets/actions/runs/99",
        },
      ],
      failedJobs: [],
      newReviewItems: [
        {
          kind: "review_comment",
          id: "1",
          author: "reviewer",
          author_association: "MEMBER",
          created_at: "2026-06-08T10:00:00Z",
          body: "Fix this",
          path: "src/app.ts",
          line: 10,
          url: "https://github.com/acme/widgets/pull/123#discussion_r1",
        },
      ],
      retriesUsed: 0,
      maxRetries: 3,
    });

    expect(actions).toEqual([
      "process_review_comment",
      "diagnose_ci_failure",
      "retry_failed_checks",
    ]);
  });

  test("blocks ready_to_merge on conflicting, unknown, blocked, dirty, draft, behind, and review-gated states", () => {
    const checks = sampleChecks();
    const blockingCases: Partial<PrInfo>[] = [
      { mergeable: "CONFLICTING", merge_state_status: "CLEAN" },
      { mergeable: "UNKNOWN", merge_state_status: "CLEAN" },
      { mergeable: "", merge_state_status: "CLEAN" },
      { mergeable: "MERGEABLE", merge_state_status: "BLOCKED" },
      { mergeable: "MERGEABLE", merge_state_status: "DIRTY" },
      { mergeable: "MERGEABLE", merge_state_status: "DRAFT" },
      { mergeable: "MERGEABLE", merge_state_status: "UNKNOWN" },
      { mergeable: "MERGEABLE", merge_state_status: "BEHIND" },
      { mergeable: "MERGEABLE", merge_state_status: "CLEAN", review_decision: "REVIEW_REQUIRED" },
      { mergeable: "MERGEABLE", merge_state_status: "CLEAN", review_decision: "CHANGES_REQUESTED" },
    ];

    for (const override of blockingCases) {
      const actions = recommendActions({
        pr: samplePr(override),
        checksSummary: checks,
        failedRuns: [],
        failedJobs: [],
        newReviewItems: [],
        retriesUsed: 0,
        maxRetries: 3,
      });
      expect(actions).toEqual(["idle"]);
    }

    const readyActions = recommendActions({
      pr: samplePr({ merge_state_status: "HAS_HOOKS", review_decision: "APPROVED" }),
      checksSummary: checks,
      failedRuns: [],
      failedJobs: [],
      newReviewItems: [],
      retriesUsed: 0,
      maxRetries: 3,
    });
    expect(readyActions).toEqual(["ready_to_merge"]);
  });
});

describe("review filtering, pending reviews, and configurable bot keywords", () => {
  test("keeps pending review feedback unseen until published", async () => {
    const state = createInitialState();
    state.seen_review_comment_ids = ["20"];
    state.seen_review_ids = ["10"];

    const review: Record<string, unknown> = {
      id: 10,
      user: { login: "octocat" },
      author_association: "MEMBER",
      state: "PENDING",
      body: "Please rename this.",
      created_at: "2026-06-08T10:00:00Z",
      submitted_at: null,
      html_url: "https://github.com/acme/widgets/pull/123#pullrequestreview-10",
    };
    const reviewComment = {
      id: 20,
      pull_request_review_id: 10,
      user: { login: "octocat" },
      author_association: "MEMBER",
      body: "Please rename this.",
      created_at: "2026-06-08T10:00:00Z",
      path: "src/example.ts",
      line: 7,
      html_url: "https://github.com/acme/widgets/pull/123#discussion_r20",
    };

    const { gh } = createMockGhRunner((args) =>
      findCommandPayload(args, {
        issueComments: [],
        reviewComments: [reviewComment],
        reviews: [review],
      }),
    );

    const pendingResult = await fetchNewReviewItems({
      gh,
      pr: samplePr(),
      state,
      authenticatedLogin: "octocat",
    });
    expect(pendingResult).toEqual([]);
    expect(state.seen_review_comment_ids).toEqual([]);
    expect(state.seen_review_ids).toEqual([]);

    review["state"] = "COMMENTED";
    review["submitted_at"] = "2026-06-08T10:05:00Z";

    const publishedItems = await fetchNewReviewItems({
      gh,
      pr: samplePr(),
      state,
      authenticatedLogin: "octocat",
    });
    expect(publishedItems.map((item) => [item.kind, item.id])).toEqual([
      ["review_comment", "20"],
      ["review", "10"],
    ]);
    expect(state.seen_review_comment_ids).toEqual(["20"]);
    expect(state.seen_review_ids).toEqual(["10"]);
  });

  test("surfaces codex and github-actions bots by default and respects --bot-keywords override", async () => {
    const comments = [
      {
        id: 1,
        user: { login: "chatgpt-codex-connector[bot]" },
        author_association: "NONE",
        created_at: "2026-06-08T10:01:00Z",
        body: "Codex review note",
        html_url: "https://github.com/acme/widgets/pull/123#issuecomment-1",
      },
      {
        id: 2,
        user: { login: "github-actions[bot]" },
        author_association: "NONE",
        created_at: "2026-06-08T10:02:00Z",
        body: "Actions comment",
        html_url: "https://github.com/acme/widgets/pull/123#issuecomment-2",
      },
      {
        id: 3,
        user: { login: "codecov[bot]" },
        author_association: "NONE",
        created_at: "2026-06-08T10:03:00Z",
        body: "Coverage noise",
        html_url: "https://github.com/acme/widgets/pull/123#issuecomment-3",
      },
      {
        id: 4,
        user: { login: "coderabbitai[bot]" },
        author_association: "NONE",
        created_at: "2026-06-08T10:04:00Z",
        body: "Rabbit review",
        html_url: "https://github.com/acme/widgets/pull/123#issuecomment-4",
      },
      {
        id: 5,
        user: { login: "drive-by-user" },
        author_association: "NONE",
        created_at: "2026-06-08T10:05:00Z",
        body: "Untrusted comment",
        html_url: "https://github.com/acme/widgets/pull/123#issuecomment-5",
      },
    ];

    const { gh } = createMockGhRunner((args) =>
      findCommandPayload(args, { issueComments: comments }),
    );

    let defaultOut = "";
    const defaultExit = await executeCli(["--pr", "123", "--once"], {
      deps: makeDeps(gh),
      writeOut: (t) => {
        defaultOut += t;
      },
      writeErr: () => {},
    });
    expect(defaultExit).toBe(0);
    const defaultParsed: unknown = JSON.parse(defaultOut);
    expect(defaultParsed).toMatchObject({
      actions: ["process_review_comment"],
      new_review_items: [
        { id: "1", author: "chatgpt-codex-connector[bot]" },
        { id: "2", author: "github-actions[bot]" },
      ],
    });

    let customOut = "";
    const customExit = await executeCli(
      ["--pr", "123", "--bot-keywords", "coderabbit", "--once"],
      {
        deps: makeDeps(gh),
        writeOut: (t) => {
          customOut += t;
        },
        writeErr: () => {},
      },
    );
    expect(customExit).toBe(0);
    const customParsed: unknown = JSON.parse(customOut);
    expect(customParsed).toMatchObject({
      actions: ["process_review_comment"],
      new_review_items: [{ id: "4", author: "coderabbitai[bot]" }],
    });
  });
});

describe("failed jobs & retry budget", () => {
  test("failedJobsFromWorkflowRuns exposes direct logs_endpoint for in-progress runs", async () => {
    const { gh } = createMockGhRunner((args) =>
      findCommandPayload(args, {
        runJobs: {
          "99": {
            jobs: [
              {
                id: 555,
                name: "unit tests",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/acme/widgets/actions/runs/99/job/555",
              },
              {
                id: 556,
                name: "lint",
                status: "completed",
                conclusion: "success",
              },
            ],
          },
        },
      }),
    );

    const failedJobs = await failedJobsFromWorkflowRuns(
      gh,
      "acme/widgets",
      [
        {
          id: 99,
          name: "CI",
          display_title: "",
          status: "in_progress",
          conclusion: "",
          html_url: "https://github.com/acme/widgets/actions/runs/99",
          head_sha: "abc123",
        },
      ],
      "abc123",
    );

    expect(failedJobs).toEqual([
      {
        run_id: 99,
        workflow_name: "CI",
        run_status: "in_progress",
        run_conclusion: "",
        job_id: 555,
        job_name: "unit tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/widgets/actions/runs/99/job/555",
        logs_endpoint: "repos/acme/widgets/actions/jobs/555/logs",
      },
    ]);
  });

  test("retry-failed-now increments retry count and stops when budget is exhausted", async () => {
    const statePath = "/tmp/retry-budget-test.json";
    const memory = createMemoryStateStore();
    const { gh, calls } = createMockGhRunner((args) =>
      findCommandPayload(args, {
        prChecks: [{ name: "test", state: "FAILURE", bucket: "fail", workflow: "CI" }],
        workflowRuns: {
          workflow_runs: [
            {
              id: 77,
              name: "CI",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/widgets/actions/runs/77",
              head_sha: "abc123",
            },
          ],
        },
        runJobs: {
          "77": {
            jobs: [
              {
                id: 88,
                name: "test",
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/acme/widgets/actions/runs/77/job/88",
              },
            ],
          },
        },
      }),
    );
    const deps = makeDeps(gh, { stateStore: memory.store });

    // Retry 1 (budget max=1): should rerun and increment retries_by_sha.
    let retryOut = "";
    const retryExit = await executeCli(
      ["--pr", "123", "--state-file", statePath, "--max-flaky-retries", "1", "--retry-failed-now"],
      {
        deps,
        writeOut: (t) => {
          retryOut += t;
        },
        writeErr: () => {},
      },
    );
    expect(retryExit).toBe(0);
    expect(JSON.parse(retryOut)).toMatchObject({
      rerun_attempted: true,
      rerun_count: 1,
      rerun_run_ids: [77],
      reason: "rerun_triggered",
    });
    expect(calls.some((cmd) => cmd.join(" ") === "-R acme/widgets run rerun 77 --failed")).toBe(true);
    expect(memory.states.get(statePath)?.retries_by_sha["abc123"]).toBe(1);

    // Retry 2 (now at max=1): should refuse rerun with retry_budget_exhausted.
    const callsBeforeExhausted = calls.length;
    let exhaustedRetryOut = "";
    const exhaustedExit = await executeCli(
      ["--pr", "123", "--state-file", statePath, "--max-flaky-retries", "1", "--retry-failed-now"],
      {
        deps,
        writeOut: (t) => {
          exhaustedRetryOut += t;
        },
        writeErr: () => {},
      },
    );
    expect(exhaustedExit).toBe(0);
    expect(JSON.parse(exhaustedRetryOut)).toMatchObject({
      rerun_attempted: false,
      rerun_count: 0,
      reason: "retry_budget_exhausted",
      snapshot: {
        actions: ["stop_exhausted_retries"],
        retry_state: { current_sha_retries_used: 1, max_flaky_retries: 1 },
      },
    });
    expect(
      calls.slice(callsBeforeExhausted).some((cmd) => cmd.includes("rerun")),
    ).toBe(false);

    // Watch mode stops immediately when retry budget is exhausted.
    const watchEvents: WatchEvent[] = [];
    const watchExit = await runWatch(
      {
        prTarget: { kind: "number", value: "123" },
        pollSeconds: 30,
        maxFlakyRetries: 1,
        stateFile: statePath,
        botKeywords: ["codex", "github-actions"],
        json: true,
      },
      deps,
      (event) => watchEvents.push(event),
    );
    expect(watchExit).toBe(0);
    expect(watchEvents.map((e) => e.event)).toEqual(["snapshot", "stop"]);
    const stopEvent = watchEvents[1];
    expect(stopEvent?.event).toBe("stop");
    if (stopEvent?.event === "stop") {
      expect(stopEvent.payload.actions).toEqual(["stop_exhausted_retries"]);
    }
  });
});

describe("watch loop behavior", () => {
  test("keeps polling an open ready_to_merge PR until aborted or closed", async () => {
    const sleeps: number[] = [];
    const events: WatchEvent[] = [];
    let pollCount = 0;

    const { gh } = createMockGhRunner((args) => {
      if (args.includes("pr") && args.includes("view")) {
        pollCount += 1;
      }
      const isClosed = pollCount >= 3;
      return findCommandPayload(args, {
        prView: {
          number: 123,
          url: "https://github.com/acme/widgets/pull/123",
          state: isClosed ? "MERGED" : "OPEN",
          mergedAt: isClosed ? "2026-06-08T12:00:00Z" : null,
          closedAt: isClosed ? "2026-06-08T12:00:00Z" : null,
          headRefName: "feature",
          headRefOid: "abc123",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
        },
      });
    });

    const deps = makeDeps(gh, {
      sleeper: {
        async sleepSeconds(seconds: number) {
          sleeps.push(seconds);
        },
      },
    });

    const exitCode = await runWatch(
      {
        prTarget: { kind: "number", value: "123" },
        pollSeconds: 30,
        maxFlakyRetries: 3,
        stateFile: "/tmp/watch-loop-test.json",
        botKeywords: ["codex", "github-actions"],
        json: true,
      },
      deps,
      (event) => events.push(event),
    );

    expect(exitCode).toBe(0);
    expect(sleeps).toEqual([30, 30]);
    expect(events.map((e) => e.event)).toEqual(["snapshot", "snapshot", "snapshot", "stop"]);
  });
});

describe("--doctor, CLI arg validation, and schema parsing errors", () => {
  test("--doctor exits 0 with structured JSON when gh is present and 1 when missing", async () => {
    const okGh = createMockGhRunner((args) => findCommandPayload(args, {}));
    let okOut = "";
    let okErr = "";
    const okExit = await executeCli(["--doctor"], {
      deps: makeDeps(okGh.gh),
      writeOut: (t) => {
        okOut += t;
      },
      writeErr: (t) => {
        okErr += t;
      },
    });
    expect(okExit).toBe(0);
    expect(okErr).toBe("");
    expect(JSON.parse(okOut)).toEqual({
      ok: true,
      gh: {
        available: true,
        version: "2.102.0",
        raw: "gh version 2.102.0 (2026-09-30)",
      },
    });

    const missingGh = createMockGhRunner(() => ({
      kind: "spawn-error",
      message: "Executable not found in $PATH",
    }));
    let failOut = "";
    let failErr = "";
    const failExit = await executeCli(["--doctor"], {
      deps: makeDeps(missingGh.gh),
      writeOut: (t) => {
        failOut += t;
      },
      writeErr: (t) => {
        failErr += t;
      },
    });
    expect(failExit).toBe(1);
    expect(failErr).toContain("babysit-pr doctor error:");
    expect(JSON.parse(failOut)).toMatchObject({
      ok: false,
      gh: {
        available: false,
        version: null,
        raw: null,
      },
    });
  });

  test("validates CLI arguments and rejects conflicting or malformed flags", async () => {
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["--pr=42", "--repo=acme/widgets", "--bot-keywords=codex,lint"])).toMatchObject({
      kind: "once",
      options: {
        prTarget: { kind: "number", value: "42" },
        repo: "acme/widgets",
        botKeywords: ["codex", "lint"],
      },
    });
    expect(parseCliArgs(["--pr", "https://github.com/acme/widgets/pull/77"])).toMatchObject({
      kind: "once",
      options: {
        prTarget: { kind: "url", value: "https://github.com/acme/widgets/pull/77" },
      },
    });

    const invalidCases: string[][] = [
      ["--bogus"],
      ["--pr", "not-a-pr"],
      ["--pr", "0"],
      ["--pr", "https://github.com/acme/widgets/issues/12"],
      ["--repo", "invalid-repo"],
      ["--poll-seconds", "0"],
      ["--poll-seconds", "abc"],
      ["--max-flaky-retries", "-1"],
      ["--bot-keywords", " , "],
      ["--watch", "--retry-failed-now"],
      ["--once", "--watch"],
      ["--doctor", "--once"],
    ];

    for (const argv of invalidCases) {
      let errOut = "";
      const exitCode = await executeCli(argv, {
        writeOut: () => {},
        writeErr: (t) => {
          errOut += t;
        },
      });
      expect(exitCode).toBe(1);
      expect(errOut).toContain("babysit-pr error:");
    }
  });

  test("rejects malformed gh JSON payloads and corrupt state files cleanly", async () => {
    const badPayloads: GhRunOutcome[] = [
      { kind: "exited", exitCode: 0, stdout: "not-json", stderr: "" },
      okJson([]),
      okJson({ number: "not-a-number" }),
    ];

    for (const badOutcome of badPayloads) {
      const { gh } = createMockGhRunner(() => badOutcome);
      let errOut = "";
      const exitCode = await executeCli(["--once"], {
        deps: makeDeps(gh),
        writeOut: () => {},
        writeErr: (t) => {
          errOut += t;
        },
      });
      expect(exitCode).toBe(1);
      expect(errOut).toContain("babysit-pr error:");
    }

    const { gh: badChecksGh } = createMockGhRunner((args) => {
      if (args.includes("checks")) return okJson({ not: "an-array" });
      return findCommandPayload(args, {});
    });
    let checksErr = "";
    const checksExit = await executeCli(["--once"], {
      deps: makeDeps(badChecksGh),
      writeOut: () => {},
      writeErr: (t) => {
        checksErr += t;
      },
    });
    expect(checksExit).toBe(1);
    expect(checksErr).toContain("gh pr checks: expected a JSON array");

    // Verify real FileStateStore rejects corrupt JSON and invalid state shape.
    const tempDir = await mkdtemp(join(tmpdir(), "babysit-pr-test-"));
    try {
      const store = createDefaultStateStore();
      const missingPath = join(tempDir, "missing.json");
      const loadedFresh = await store.load(missingPath);
      expect(loadedFresh.fresh).toBe(true);

      await store.save(missingPath, {
        ...loadedFresh.state,
        pr: { repo: "acme/widgets", number: 123 },
        retries_by_sha: { abc123: 2 },
      });
      const reloaded = await store.load(missingPath);
      expect(reloaded.fresh).toBe(false);
      expect(reloaded.state.retries_by_sha["abc123"]).toBe(2);

      const badJsonPath = join(tempDir, "bad.json");
      await writeFile(badJsonPath, "{broken", "utf8");
      await expect(store.load(badJsonPath)).rejects.toThrow("not valid JSON");

      const badShapePath = join(tempDir, "bad-shape.json");
      await writeFile(
        badShapePath,
        JSON.stringify({ seen_review_ids: "should-be-array" }),
        "utf8",
      );
      await expect(store.load(badShapePath)).rejects.toThrow("expected an array of strings");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects invalid actions/runs, jobs, user, and reviews schemas", async () => {
    const schemaFailures: { readonly route: Record<string, unknown>; readonly expected: string }[] = [
      {
        route: { user: {} },
        expected: "gh api user.login: expected a non-empty GitHub login",
      },
      {
        route: { workflowRuns: { workflow_runs: "not-array" } },
        expected: "actions/runs.workflow_runs: expected an array",
      },
      {
        route: {
          workflowRuns: {
            workflow_runs: [
              { id: 10, status: "in_progress", conclusion: "", head_sha: "abc123" },
            ],
          },
          runJobs: { "10": { jobs: "not-array" } },
        },
        expected: "actions/runs/jobs.jobs: expected an array",
      },
      {
        route: { reviews: { not: "array" } },
        expected: "pulls/reviews: expected a JSON array",
      },
    ];

    for (const failure of schemaFailures) {
      const { gh } = createMockGhRunner((args) => findCommandPayload(args, failure.route));
      let errOut = "";
      const exitCode = await executeCli(["--once"], {
        deps: makeDeps(gh),
        writeOut: () => {},
        writeErr: (t) => {
          errOut += t;
        },
      });
      expect(exitCode).toBe(1);
      expect(errOut).toContain(failure.expected);
    }
  });
});

describe("fork PRs, pagination, retry skip reasons, and AbortSignal", () => {
  test("prefers base repo from PR URL over fork headRepositoryOwner", async () => {
    const { gh } = createMockGhRunner((args) =>
      findCommandPayload(args, {
        prView: {
          number: 9,
          url: "https://github.com/upstream/core/pull/9",
          state: "OPEN",
          mergedAt: null,
          closedAt: null,
          headRefName: "fix",
          headRefOid: "deadbeef",
          headRepository: { name: "core", owner: { login: "contributor" } },
          headRepositoryOwner: { login: "contributor" },
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "",
        },
      }),
    );
    const { snapshot } = await collectSnapshot(
      {
        prTarget: { kind: "auto" },
        pollSeconds: 30,
        maxFlakyRetries: 3,
        botKeywords: ["codex", "github-actions"],
        json: true,
      },
      makeDeps(gh),
    );
    expect(snapshot.pr.repo).toBe("upstream/core");
  });

  test("paginates gh api list endpoints across pages and surfaces trusted human authors", async () => {
    const { gh, calls } = createMockGhRunner((args) => {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("page=1")) {
        return okJson([
          { id: 1, user: { login: "octocat" }, author_association: "NONE", state: "COMMENTED" },
          { id: 2, user: { login: "maint" }, author_association: "OWNER", state: "APPROVED" },
        ]);
      }
      return okJson([
        { id: 3, user: { login: "outside" }, author_association: "CONTRIBUTOR", state: "COMMENTED" },
      ]);
    });

    const allPages = await ghApiListPaginated(
      gh,
      "repos/acme/widgets/pulls/123/reviews",
      parseGhReviewsPage,
      "acme/widgets",
      2,
    );
    expect(allPages.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(calls.length).toBe(2);

    const state = createInitialState();
    const { gh: reviewGh } = createMockGhRunner((args) =>
      findCommandPayload(args, {
        reviews: [
          {
            id: 1,
            user: { login: "octocat" },
            author_association: "NONE",
            state: "COMMENTED",
            submitted_at: "2026-06-08T10:00:00Z",
            body: "Self note",
          },
          {
            id: 2,
            user: { login: "maintainer" },
            author_association: "OWNER",
            state: "APPROVED",
            submitted_at: "2026-06-08T10:01:00Z",
            body: "LGTM",
          },
          {
            id: 3,
            user: { login: "driveby" },
            author_association: "NONE",
            state: "COMMENTED",
            submitted_at: "2026-06-08T10:02:00Z",
            body: "Ignored untrusted",
          },
        ],
      }),
    );

    const surfaced = await fetchNewReviewItems({
      gh: reviewGh,
      pr: samplePr(),
      state,
      authenticatedLogin: "octocat",
    });
    expect(surfaced.map((item) => item.id)).toEqual(["1", "2"]);
  });

  test("retryFailedNow reports accurate skip reasons for non-retriable states", async () => {
    const prTarget: PrTarget = { kind: "number", value: "123" };
    const baseOpts = {
      prTarget,
      pollSeconds: 30,
      maxFlakyRetries: 3,
      stateFile: "/tmp/skip-reasons.json",
      botKeywords: ["codex", "github-actions"],
      json: true,
    };

    const scenarios: {
      readonly name: string;
      readonly route: Parameters<typeof findCommandPayload>[1];
      readonly expectedReason: RetryReason;
    }[] = [
      {
        name: "pr_closed",
        route: {
          prView: {
            number: 123,
            url: "https://github.com/acme/widgets/pull/123",
            state: "CLOSED",
            closedAt: "2026-06-08T10:00:00Z",
            headRefOid: "abc123",
          },
        },
        expectedReason: "pr_closed",
      },
      {
        name: "no_failed_pr_checks",
        route: {
          prChecks: [{ name: "ci", state: "SUCCESS", bucket: "pass" }],
        },
        expectedReason: "no_failed_pr_checks",
      },
      {
        name: "no_failed_runs",
        route: {
          prChecks: [{ name: "ci", state: "FAILURE", bucket: "fail" }],
          workflowRuns: { workflow_runs: [] },
        },
        expectedReason: "no_failed_runs",
      },
      {
        name: "checks_still_pending",
        route: {
          prChecks: [
            { name: "lint", state: "FAILURE", bucket: "fail" },
            { name: "e2e", state: "IN_PROGRESS", bucket: "pending" },
          ],
          workflowRuns: {
            workflow_runs: [
              { id: 55, name: "Lint", status: "completed", conclusion: "failure", head_sha: "abc123" },
            ],
          },
        },
        expectedReason: "checks_still_pending",
      },
      {
        name: "failed_runs_missing_ids",
        route: {
          prChecks: [{ name: "ci", state: "FAILURE", bucket: "fail" }],
          workflowRuns: {
            workflow_runs: [
              { id: null, name: "CI", status: "completed", conclusion: "failure", head_sha: "abc123" },
            ],
          },
        },
        expectedReason: "failed_runs_missing_ids",
      },
    ];

    for (const scenario of scenarios) {
      const { gh } = createMockGhRunner((args) => findCommandPayload(args, scenario.route));
      const result = await retryFailedNow(baseOpts, makeDeps(gh));
      expect(result.rerun_attempted).toBe(false);
      expect(result.reason).toBe(scenario.expectedReason);
    }
  });

  test("runWatch exits cleanly when AbortSignal aborts during sleep", async () => {
    const controller = new AbortController();
    const { gh } = createMockGhRunner((args) => findCommandPayload(args, {}));
    const events: WatchEvent[] = [];

    const exitCode = await runWatch(
      {
        prTarget: { kind: "number", value: "123" },
        pollSeconds: 30,
        maxFlakyRetries: 3,
        stateFile: "/tmp/abort-test.json",
        botKeywords: ["codex", "github-actions"],
        json: true,
      },
      makeDeps(gh, {
        sleeper: {
          async sleepSeconds(_seconds, signal) {
            controller.abort();
            expect(signal?.aborted).toBe(true);
          },
        },
      }),
      (event) => events.push(event),
      controller.signal,
    );

    expect(exitCode).toBe(0);
    expect(events.map((e) => e.event)).toEqual(["snapshot"]);
  });
});

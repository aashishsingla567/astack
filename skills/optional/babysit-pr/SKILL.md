---
name: babysit-pr
description: >-
  Monitor a GitHub pull request by polling CI checks, workflow runs, mergeability,
  and review comments until merged, closed, or blocked. Use when asked to watch
  a PR, diagnose CI failures, rerun flaky jobs, or handle review feedback.
---

# PR babysitter

Monitor an open GitHub pull request with the `packages/babysit-pr` package until the PR merges, closes, or hits a blocker that needs human help.

Treat a green, mergeable, review-clean snapshot as a progress milestone rather than a reason to stop. Keep watching while the PR stays open so late review comments and merge conflicts surface right away.

## Inputs

Accept one of these PR targets:

- No explicit PR: infer the PR from the current branch (`--pr auto`)
- PR number
- PR URL

## Commands

Verify that `gh` is available before starting:

```bash
bun run packages/babysit-pr/src/cli.ts --doctor
```

Run a one-shot diagnostic snapshot:

```bash
bun run packages/babysit-pr/src/cli.ts --pr auto --once
```

Start continuous monitoring (JSONL stream):

```bash
bun run packages/babysit-pr/src/cli.ts --pr auto --watch
```

Trigger a flaky job rerun when the watcher recommends `retry_failed_checks`:

```bash
bun run packages/babysit-pr/src/cli.ts --pr auto --retry-failed-now
```

Target a specific PR or customize review bot keywords:

```bash
bun run packages/babysit-pr/src/cli.ts --pr <number-or-url> --once
bun run packages/babysit-pr/src/cli.ts --pr auto --bot-keywords codex,github-actions --watch
```

## Monitoring loop

When the user asks you to monitor or babysit a PR, start in `--watch` mode unless you need a single `--once` diagnostic snapshot. Keep consuming watcher output in the same turn. Do not detach a `--watch` process and end the turn while monitoring is still active.

On each snapshot from `--once` or `--watch`:

1. Read the `actions` array first.
2. If `stop_pr_closed` is present, report that the PR is merged or closed and stop polling.
3. If `process_review_comment` is present, inspect `new_review_items` before acting on CI failures or mergeability.
4. If `diagnose_ci_failure` is present, fetch the failed job logs and classify whether the failure is branch-related or flaky.
5. If a failure comes from this branch, patch the code locally, commit, and push.
6. If a failure is flaky or unrelated to the branch and `retry_failed_checks` is present, run `--retry-failed-now`.
7. If both actionable review feedback and `retry_failed_checks` appear, address the review feedback first because pushing a new commit retriggers CI on the new SHA.
8. If `stop_exhausted_retries` appears, report the persistent failure and stop for user help.
9. After any push or rerun, return to `--watch` on the updated SHA in the same turn without asking whether to keep watching.

## CI failure classification

Inspect failed runs and jobs with `gh` before choosing a rerun:

```bash
gh run view <run-id> --json jobs,name,workflowName,conclusion,status,url,headSha
gh api repos/<owner>/<repo>/actions/runs/<run-id>/jobs -X GET -f per_page=100
gh api repos/<owner>/<repo>/actions/jobs/<job-id>/logs > /tmp/astack-gh-job-<job-id>-logs.zip
gh run view <run-id> --log-failed
```

When a workflow run is still pending and `failed_jobs` already lists a failed job, fetch that job's `logs_endpoint` right away instead of waiting for `gh run view --log-failed`.

Patch code only when logs point to files, tests, lint, types, or build configuration changed on this branch. Never edit unrelated tests, CI workflows, or dependency pins to work around transient runner, network, or registry failures. If classification is unclear, inspect the failed job logs once before running `--retry-failed-now`.

## Example when a check fails after a push

- **Bad** Rerun the last failed job because its name matches the red check.
- **Good** Compare the failed run's `headSha` with the current PR head. If the failure belongs to the previous commit, leave it alone and inspect the current run.

## Review comment handling

The watcher surfaces published PR issue comments, inline review comments, and review submissions (`COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`). Pending reviews and their inline comments stay hidden and unmarked until the reviewer publishes the review.

By default, the watcher surfaces comments from trusted human authors (`OWNER`, `MEMBER`, `COLLABORATOR`, and the authenticated operator). It also surfaces bots whose login matches `--bot-keywords` (default `codex,github-actions`, which matches `chatgpt-codex-connector[bot]` and `github-actions[bot]`). It ignores other bots. On a fresh state file, existing published review feedback surfaces right away, so open comments are not missed.

When a published review comment is technically valid and actionable:

1. Patch the code locally on the PR head branch.
2. Commit with `fix: address PR review feedback (#<n>)` and push.
3. Resolve the review thread only if the GitHub state mutation policy allows it.
4. Resume `--watch` in the same turn on the new head SHA.

If a code review thread is already marked resolved on GitHub, skip it unless new unresolved follow-up feedback appears. If a later snapshot surfaces an approved automated reply from the authenticated operator account, treat it as already handled and do not reply again.

## GitHub state mutation policy

You may read PR state and push commits to the PR head branch. Before making any code or thread change, verify live PR state with `gh` directly instead of relying only on cached watcher output.

Never post replies to human review comments or threads automatically. When a human comment is non-actionable, already addressed, or asks a question, show the comment and a draft reply to the user and wait for confirmation. When posting an approved reply or resolving an allowed thread, prefix the comment with `[automated]` and name the commit SHA that includes the fix.

You may resolve review threads created by the requesting user or by an approved automated review bot. Do not resolve threads or leave comments where other humans have participated. Unless the user asks explicitly, never mark a PR as draft or ready for review, and never close or reopen a PR.

## Git safety rules

- Work only on the PR head branch and avoid destructive git commands.
- Check `git status` before editing. If unrelated uncommitted changes exist, stop and ask the user.
- Use clear commit messages such as `fix: resolve CI failure on PR #<n>` and `fix: address PR review feedback (#<n>)`.
- Run only one `--watch` process per PR state file at a time.

## Stop conditions

Stop polling only when one of these conditions holds:

- The PR is merged or closed (`stop_pr_closed`).
- The retry budget is exhausted (`stop_exhausted_retries`).
- User intervention is required because of dirty local changes, `gh` auth failures, push rejections, CI infrastructure outages, or review feedback that needs a product decision or human reply.

Keep polling when `actions` only contains `idle` (checks pending, mergeability unknown, or `REVIEW_REQUIRED`) or when `actions` is `ready_to_merge` while the PR remains open.

## Output expectations

During quiet polling intervals, emit brief status updates only when checks, reviews, or mergeability change. When CI first passes all checks for a head SHA, emit one concise green milestone update and keep watching for review approval.

When a terminal stop condition ends monitoring, provide a final summary covering:

- Final PR head SHA
- CI status summary
- Mergeability and conflict state
- Fixes pushed
- Flaky retry cycles used
- Remaining unresolved failures or review comments

## References

- [CI and review heuristics](references/heuristics.md)
- [GitHub CLI and API notes](references/github-api-notes.md)

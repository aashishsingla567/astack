# CI and review heuristics

## CI classification checklist

Treat a failure as branch-related when logs point to a regression caused by the PR branch:

- Compile, typecheck, or lint failures in files or modules touched by the branch
- Deterministic unit or integration test failures in changed areas
- Snapshot output mismatches caused by UI or text changes in the branch
- Static analysis violations introduced by the latest push
- Build script or configuration changes in the PR causing a deterministic failure

Treat a failure as likely flaky or unrelated when evidence points to transient or external issues:

- DNS, network, or package registry timeout errors while fetching dependencies
- Runner image provisioning or startup failures
- GitHub Actions infrastructure or service outages
- Cloud or third-party rate limits and transient API outages
- Non-deterministic failures in unrelated integration tests with known flake patterns

Do not patch likely flaky or unrelated failures. Use the retry budget for rerunnable failures, wait for pending jobs, or stop and report the blocker when the failure is persistent or infrastructure-owned. If logs are ambiguous, inspect the failed job once before running `--retry-failed-now`.

## Decision tree

1. If the PR is merged or closed, stop.
2. If any check or job has failed:
   - Diagnose the failure first.
   - If the run is still pending and `failed_jobs` lists a failed job, fetch that job's logs and diagnose right away.
   - If the failure is branch-related, patch locally, commit, and push.
   - If the failure is flaky or unrelated and all checks for the current SHA are terminal, rerun failed jobs with `--retry-failed-now`.
   - If the failure is flaky or unrelated and cannot be safely rerun, stop and report the blocker without editing unrelated tests, build scripts, CI config, or dependency pins.
   - If checks are still pending and no failed job is available yet, wait.
3. If flaky reruns for the same head SHA reach `--max-flaky-retries` (default 3), stop and report the persistent failure.
4. Independently, process any newly surfaced published review items before rerunning flaky jobs on the old SHA.

## Review comment criteria

Address a review comment in code when all of these hold:

- The comment is technically correct.
- The change is actionable on the current branch.
- The requested change matches the user's explicit intent and guidance.
- The change can be made safely without unrelated refactors.

Fix valid feedback in code when possible, but never post a GitHub reply to a human comment or thread unless the user confirms the exact message.

Do not auto-fix a review item when any of these apply:

- The comment is ambiguous and needs clarification.
- The request conflicts with explicit user instructions.
- The proposed change requires product or design decisions the user has not made.
- The local worktree has dirty unrelated state that makes safe editing uncertain.
- The comment only needs a written answer or disagreement response. Propose the reply to the user in chat instead of posting it on GitHub.

## Stop-and-ask conditions

Stop monitoring and ask the user when any of these happen:

- The local worktree has unrelated uncommitted changes.
- `gh` authentication or permissions fail.
- Pushing to the PR branch fails.
- CI failures persist after exhausting the flaky retry budget.
- Reviewer feedback requires a product decision or cross-team coordination.
- A human review comment requires a written GitHub reply rather than a code change.

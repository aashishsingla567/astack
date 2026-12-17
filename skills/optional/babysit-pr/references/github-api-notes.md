# GitHub CLI and API notes for `babysit-pr`

## Primary commands used

### PR metadata

```bash
gh pr view --json number,url,state,mergedAt,closedAt,headRefName,headRefOid,headRepository,headRepositoryOwner,mergeable,mergeStateStatus,reviewDecision
```

The watcher uses this output to resolve PR number, URL, repository slug, head branch, head SHA, closed or merged state, mergeability, and review decision.

### PR checks summary

```bash
gh pr checks --json name,state,bucket,link,workflow,event,startedAt,completedAt
```

The watcher uses this output to count pending, failed, and passed checks and to determine whether the current CI round is terminal.

### Workflow runs for head SHA

```bash
gh api repos/{owner}/{repo}/actions/runs -X GET -f head_sha=<sha> -f per_page=100
```

This endpoint discovers failed workflow runs and rerunnable run IDs for the current head SHA.

### Failed log inspection

```bash
gh run view <run-id> --json jobs,name,workflowName,conclusion,status,url,headSha
gh api repos/{owner}/{repo}/actions/runs/{run-id}/jobs -X GET -f per_page=100
gh api repos/{owner}/{repo}/actions/jobs/{job-id}/logs > /tmp/astack-gh-job-{job-id}-logs.zip
gh run view <run-id> --log-failed
```

Use the direct job logs endpoint as soon as a job fails because `gh run view --log-failed` often omits logs until the overall workflow run finishes.

### Retry failed jobs

```bash
gh run rerun <run-id> --failed
```

This command reruns only failed jobs and their dependents for a workflow run.

## Review and identity endpoints

- Authenticated operator: `gh api user`
- Issue comments on PR: `gh api repos/{owner}/{repo}/issues/<pr_number>/comments?per_page=100&page=<n>`
- Inline PR review comments: `gh api repos/{owner}/{repo}/pulls/<pr_number>/comments?per_page=100&page=<n>`
- Review submissions: `gh api repos/{owner}/{repo}/pulls/<pr_number>/reviews?per_page=100&page=<n>`

Note that `gh api` omits `-R` on calls because each endpoint already embeds `repos/{owner}/{repo}`.

Each inline review comment carries `pull_request_review_id`, which maps back to its parent review. Parent reviews with `state` equal to `PENDING` and their inline comments remain unrecorded until the review is published.

## JSON fields consumed by the watcher

### `gh pr view`

- `number`
- `url`
- `state`
- `mergedAt`
- `closedAt`
- `headRefName`
- `headRefOid`
- `headRepository`
- `headRepositoryOwner`
- `mergeable`
- `mergeStateStatus`
- `reviewDecision`

### `gh pr checks`

- `bucket` (`pass`, `fail`, `pending`, `skipping`, `cancel`)
- `state`
- `name`
- `workflow`
- `link`

### Actions runs API (`workflow_runs[]`)

- `id`
- `name`
- `display_title`
- `status`
- `conclusion`
- `html_url`
- `head_sha`

### Actions run jobs API (`jobs[]`)

- `id`
- `name`
- `status`
- `conclusion`
- `html_url`

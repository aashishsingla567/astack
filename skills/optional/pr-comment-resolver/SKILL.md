---
name: pr-comment-resolver
description: Audit every review thread and comment on a GitHub PR, check each against the code on the PR head, then post one status summary tagging the author and resolve the fixed threads. Load when asked to check, summarize or resolve PR review comments.
---

# PR comment resolver

Audit all inline threads and discussion on a PR, decide which are addressed, post one summary comment tagging the author, and resolve the threads that are fixed.

## Scope and permissions

- Posting the summary and resolving threads are visible on GitHub. Do them only when the user asked for the summary or for threads to be resolved in this task. If they only asked for the status, report it in chat and stop.
- If the user also wants the comments fixed, make the code changes locally. Commit or push only if they asked for that too. A thread counts as Fixed only when the fix is on the PR's head branch on GitHub, not just in your working tree.

## Reviewers

Treat human and bot threads with the same rubric. Do not filter by author. Bot comments that only post links (issue trackers, stack warnings) are not review feedback.

## Example when a review thread is outdated

A reviewer asked for an empty-list check. A later commit moved the function.

- **Bad** Mark the thread fixed because GitHub shows `isOutdated: true`.
- **Good** Find the function at the PR head. If it still reads `items[0].name` without a guard, report the new location and leave the thread open.

## Workflow

### 0. Repo and PR

```bash
REPO=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')
PR_NUMBER="$1"
gh pr view "$PR_NUMBER" --json title,author,headRefName,headRefOid,state
```

Pass the PR number and thread IDs to GraphQL as variables (`-F name=value`), never by splicing them into the query text.

### 1. Review threads (resolved state)

Use the GraphQL `reviewThreads` connection. The REST comments endpoint has no resolved state.

```bash
THREADS_QUERY=$(mktemp)
cat > "$THREADS_QUERY" <<'EOF'
query($url: URI!, $cursor: String) {
  resource(url: $url) {
    ... on PullRequest {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 20) { nodes { author { login } body createdAt } }
        }
      }
    }
  }
}
EOF

gh api graphql \
  -F query="@${THREADS_QUERY}" \
  -F url="https://github.com/${REPO}/pull/${PR_NUMBER}" \
  --jq '
    if .errors then error("GraphQL errors: \(.errors)") else
      .data.resource.reviewThreads
      | {pageInfo, threads: [.nodes[] | {
          id, isResolved, isOutdated, path, line,
          user: (.comments.nodes[0].author.login // "ghost"),
          comment: ((.comments.nodes[0].body // "") | split("\n") | .[0] | .[0:160]),
          replies: (.comments.nodes | length)
        }]}
    end'
```

If `pageInfo.hasNextPage` is true, re-run with `-F cursor=<endCursor>` until it is false. Do not report "all addressed" from the first page alone. `isOutdated: true` means the line moved. It does not mean the issue was fixed.

### 2. Discussion comments

```bash
gh api --paginate "repos/${REPO}/issues/${PR_NUMBER}/comments" \
  --jq '.[] | {id, user: .user.login, body: (.body | split("\n") | .[0] | .[0:160])}'
```

Skip pure automation chatter when categorizing (bot commands, issue-tracker link comments, stack warnings), but list it as skipped in the audit.

### 3. Categorize each thread

Read the full thread and the current code at `path` on the PR head (`gh pr diff`, or `git show origin/<headRefName>:<path>`) before deciding:

- Resolved: `isResolved` is already true.
- Fixed: the code on the PR head addresses the comment. Name the change.
- Not fixed: still applies to the head code.
- Not valid: the thread itself shows agreement that it does not apply. Leave these unresolved for the author.

### 4. Post the summary

Skip posting if there are no threads and no discussion comments. Otherwise write the body to a temp file and post it. If posting fails, stop. Never resolve threads without the summary on record.

```bash
COMMENT_FILE=$(mktemp)
# write the body into "$COMMENT_FILE"
gh pr comment "$PR_NUMBER" --body-file "$COMMENT_FILE" || {
  echo "Summary comment failed; not resolving any threads." >&2
  exit 1
}
```

Body format:

```markdown
@{author} resolution status of the review comments on this PR:

## Fixed (N)

| #   | Severity | File    | Issue       | Resolution      |
| --- | -------- | ------- | ----------- | --------------- |
| 1   | Critical | file.ts | description | how it is fixed |

## Not fixed (N)

| #   | Severity  | File    | Issue       | Risk   |
| --- | --------- | ------- | ----------- | ------ |
| 1   | Important | file.ts | description | Medium |

## Already resolved (N)

## Not valid (N)

| #   | Reason                             |
| --- | ---------------------------------- |
| 1   | agreed in thread as not applicable |

Must fix before merge: #1, #2
```

Put the must-fix list last.

### 5. Resolve the fixed threads

Resolve only the threads categorized Fixed. Assert the result on every call so permission errors and bad IDs fail loudly.

```bash
RESOLVE_QUERY=$(mktemp)
cat > "$RESOLVE_QUERY" <<'EOF'
mutation($threadId: ID!) {
  resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } }
}
EOF

for THREAD_ID in $FIXED_THREAD_IDS; do
  gh api graphql -F query="@${RESOLVE_QUERY}" -F threadId="$THREAD_ID" \
    --jq 'if .errors then error("GraphQL errors: \(.errors)")
          elif .data.resolveReviewThread.thread.isResolved != true then error("not resolved: \(.data.resolveReviewThread.thread.id)")
          else .data.resolveReviewThread.thread end'
done
```

`FIXED_THREAD_IDS` is the space-separated list of `id` values from step 1 that you marked Fixed.

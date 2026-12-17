# Failure modes & recovery

Companion to `SKILL.md`. Prefer native `gh stack` recovery when detection → native.

## Tip missing from stack UI (`--base`-only bug)

**Signal:** Dependent PR has correct `baseRefName` / parent branch, but GitHub stack widget omits it, or GraphQL `pullRequest.stack` is `null`, or `gh stack view` does not list the tip PR.

**Cause:** `gh pr create --base <parent>` never creates/joins a Stack object.

**Recovery:**

```bash
# Append tip to existing stack (stack number from UI / view --short header "Stack #N")
gh stack link <stackNumber> <tipPrNumber> --remote origin

# Or relink full chain bottom → tip
gh stack link <bottomPr> <midPr> <tipPr> --remote origin

gh stack view --json
# GraphQL verify:
gh api graphql -f query='
query($o:String!,$n:String!,$p:Int!) {
  repository(owner:$o,name:$n) {
    pullRequest(number:$p) {
      stack { number size entries(first:20) { nodes { position pullRequest { number } } } }
    }
  }
}' -F o=OWNER -F n=REPO -F p=<tipPr>
```

**Do not** declare success from `baseRefName` alone.

---

## Mid-stack rebase conflict (exit 3)

**Signal:** `gh stack rebase` or `gh stack sync` exits **3**; conflicted paths on stderr.

| Command  | State after conflict                     |
| -------- | ---------------------------------------- |
| `rebase` | Stops mid-flight; fix in place           |
| `sync`   | Restores all branches first, then exit 3 |

```bash
# After rebase conflict:
git add <resolved-paths>
gh stack rebase --continue
# bail entire stack:
gh stack rebase --abort

# After sync conflict: stack already restored — recreate conflict then continue:
gh stack rebase
# … resolve … → --continue
```

Enable `rerere` (`init` does this). Resolve one layer fully before continuing upstack.
Manual path: `GIT_EDITOR=true git rebase --continue` / `--abort` / `--skip`.

---

## `needsRebase` / ⚠ in view

**Signal:** `gh stack view --json` → `needsRebase: true`, or `--short` shows ⚠.

**Meaning:** Parent tip is no longer an ancestor of this branch (`base` SHA in JSON may be stale).

```bash
gh stack sync
# or:
gh stack rebase
gh stack push --remote origin
gh stack view --json
```

---

## Squash-merge retarget / SHA divergence

**Signal:** Bottom squash-merged; child still contains old commits; huge “diff vs trunk”; conflicts replaying merged SHAs.

**Native:**

```bash
gh stack sync            # uses --onto automatically
gh stack sync --prune    # drop local merged branches
gh stack view --json     # lower layer isMerged / MERGED
```

**Manual:**

1. `gh pr edit <child> --base "$TRUNK"` **before** deleting parent remote branch
2. `git fetch origin`
3. `git rebase --onto origin/$TRUNK <old-parent-tip> <child>`
4. `git push --force-with-lease`
5. If auto-closed: `gh pr reopen` + fix `--base`

Deleting the parent branch first can **auto-close** the child (orphaned top).

---

## Force-with-lease rejected

**Signal:** `git push --force-with-lease` or `gh stack push` fails; remote has commits you lack.

```bash
git fetch origin
git log HEAD..origin/<branch> --oneline   # inspect unknown commits
# reconcile (reset/rebase/merge) — do NOT bare --force unless user explicitly orders
gh stack push --remote origin             # retry after fix
```

Push is **non-atomic** across stack branches — fix the rejected branch, then re-push the rest.

---

## Merge queue

**Signal:** PRs `isQueued` / ◎; eject of one layer ejects upstack; oversized stacks may split across queue groups (+50% size allowance may apply).

```bash
# Prefer stack-aware merge (queues whole prefix when MQ enabled):
gh stack merge <pr-or-stack#> --yes --squash
# Method flags may be ignored with a warning when the queue chooses the method.
```

On eject: fix the failing PR, then re-queue the **remaining** stack (`gh stack merge` again).  
Preview caveat: squash + merge-queue edge cases — prefer `gh stack sync` after partial land.

Auto-merge is **not** supported for stacked PRs.

---

## Draft blocks land

**Signal:** Merge rejected because a lower (or target) PR is draft.

```bash
gh pr ready <n>
# or recreate/submit ready:
gh stack submit --auto --open
gh stack merge <n> --yes --squash
```

Keep upstack draft until bottom is ready when that policy helps; do not leave the **bottom** draft when trying to land.

---

## Cross-fork unsupported

Native stacks are **same-repository only**. PR from a fork cannot join a native stack with `gh stack link` / submit.

**Options:** Push a same-repo branch and stack there; or manual review of the fork PR without native stack UI.

---

## Graphite coexistence (`.graphite_repo_config`)

**Signal:** `.git/.graphite_repo_config` present; user or agent also runs `gh stack`.

| Policy                    | Action                                                                      |
| ------------------------- | --------------------------------------------------------------------------- |
| User wants Graphite       | Yield to Graphite skill; do not run `gh stack` on that chain                |
| User wants native GitHub  | Use `gh stack`; avoid `gt submit`/`restack` on the same branches            |
| Both metadata files exist | Pick **one** source of truth per stack; mixing causes divergent parent maps |

Local Graphite cache ≠ GitHub Stack object. `gt submit` does not replace `gh stack link`/`submit`.

---

## Local ↔ remote topology divergence

**Signal:** `gh stack sync` prints both chains, exits **0**, message `Sync aborted`.

- **Keep remote:** `gh stack unstack --local` → `gh stack checkout <stack#>`
- **Keep local:** `gh stack unstack` → `gh stack submit --auto`

Neither deletes PRs/branches. Queued / merging PRs may stay stacked remotely until cleared.

---

## Branch in multiple stacks (exit 6)

```bash
gh stack checkout <branch-unique-to-intended-stack>
# or address by number: gh stack merge 7 --yes
```

---

## Stack file locked (exit 8)

Wait ~5s and retry. Persistent lock → find other `gh stack` process and stop it.

---

## Agent hung on TUI

**Cause:** bare `gh stack view` / `submit` / `modify` / `switch` / `checkout` under a PTY.

Kill the hung process. Rerun with `view --json`, `submit --auto`, `merge --yes`, named targets. Never `modify`/`switch`.

---

## Signed commits + UI “Rebase stack”

UI rebase may produce **unsigned** commits. Prefer local `gh stack rebase` + `gh stack push`.

---

## Completed / merged stack cannot grow

`submit` on remaining branches after the old stack fully merged starts a **new** stack rooted at trunk. Verify with `view --json` (new stack number).

---

## Exit code cheat sheet

| Code | Meaning             | Recovery                                             |
| ---- | ------------------- | ---------------------------------------------------- |
| 2    | Not in a stack      | `init` / `checkout`                                  |
| 3    | Rebase conflict     | continue/abort as above                              |
| 4    | GitHub API          | `gh auth status`; retry                              |
| 5    | Bad args            | fix invocation / `--help`                            |
| 6    | Ambiguous stack     | checkout unique branch                               |
| 7    | Rebase in progress  | `--continue` / `--abort`                             |
| 8    | Lock                | retry ~5s                                            |
| 9    | Feature unavailable | **manual fallback**; tell user                       |
| 10   | Modify recovery     | `modify --abort` (humans); agents: unstack + re-init |

See also: [danger.md](danger.md) · [gh-stack-native.md](gh-stack-native.md) · [workflows.md](workflows.md).

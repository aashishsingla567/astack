# Failure modes and recovery

This file goes with `SKILL.md`. When detection selects native stacks, prefer the native `gh stack` recovery.

## Tip missing from the stack UI (the `--base`-only bug)

**Signal:** A dependent PR has the correct `baseRefName` and parent branch, but the GitHub stack widget omits it, GraphQL `pullRequest.stack` is `null`, or `gh stack view` does not list the tip PR.

**Cause:** `gh pr create --base <parent>` never creates or joins a Stack object.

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

Do not declare success from `baseRefName` alone.

---

## Mid-stack rebase conflict (exit 3)

**Signal:** `gh stack rebase` or `gh stack sync` exits 3 and prints the conflicted paths on stderr.

| Command  | State after a conflict                       |
| -------- | -------------------------------------------- |
| `rebase` | Stops mid-flight; fix the conflict in place  |
| `sync`   | Restores all branches first, then exits 3    |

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

Enable `rerere` (`init` does this for you). Resolve one layer fully before you continue upstack.
On the manual path, use `GIT_EDITOR=true git rebase --continue`, `--abort`, or `--skip`.

---

## `needsRebase` or ⚠ in view

**Signal:** `gh stack view --json` shows `needsRebase: true`, or `--short` shows ⚠.

**Meaning:** The parent tip is no longer an ancestor of this branch. The `base` SHA in the JSON may be stale.

```bash
gh stack sync
# or:
gh stack rebase
gh stack push --remote origin
gh stack view --json
```

---

## Squash-merge retarget and SHA divergence

**Signal:** The bottom PR was squash-merged, but the child still contains the old commits. The child shows a huge diff against trunk, or conflicts appear while replaying merged SHAs.

**Native:**

```bash
gh stack sync            # uses --onto automatically
gh stack sync --prune    # drop local merged branches
gh stack view --json     # lower layer isMerged / MERGED
```

**Manual:**

1. Run `gh pr edit <child> --base "$TRUNK"` before you delete the parent's remote branch.
2. Run `git fetch origin`.
3. Run `git rebase --onto origin/$TRUNK <old-parent-tip> <child>`.
4. Run `git push --force-with-lease`.
5. If GitHub auto-closed the child, run `gh pr reopen` and fix `--base`.

If you delete the parent branch first, GitHub can auto-close the child and leave an orphaned top.

---

## Force-with-lease rejected

**Signal:** `git push --force-with-lease` or `gh stack push` fails because the remote has commits you lack.

```bash
git fetch origin
git log HEAD..origin/<branch> --oneline   # inspect unknown commits
# reconcile (reset/rebase/merge) — do NOT bare --force unless user explicitly orders
gh stack push --remote origin             # retry after fix
```

Push is not atomic across the stack's branches. Fix the rejected branch, then push the rest again.

---

## Merge queue

**Signal:** PRs show `isQueued` or ◎. Ejecting one layer also ejects every layer above it. Oversized stacks may split across queue groups, and an extra 50% size allowance may apply.

```bash
# Prefer stack-aware merge (queues whole prefix when MQ enabled):
gh stack merge <pr-or-stack#> --yes --squash
# Method flags may be ignored with a warning when the queue chooses the method.
```

After an eject, fix the failing PR, then re-queue the remaining stack by running `gh stack merge` again.
While stacked PRs are in preview, squash merges through a merge queue have edge cases. After a partial land, prefer `gh stack sync`.

Auto-merge is not supported for stacked PRs.

---

## Draft blocks land

**Signal:** The merge is rejected because a lower PR, or the target PR, is a draft.

```bash
gh pr ready <n>
# or recreate/submit ready:
gh stack submit --auto --open
gh stack merge <n> --yes --squash
```

You may keep upstack PRs as drafts until the bottom is ready. Do not leave the bottom PR as a draft when you try to land.

---

## Cross-fork stacks are unsupported

Native stacks work within one repository only. A PR from a fork cannot join a native stack through `gh stack link` or `submit`.

Options: push a branch to the same repository and stack there, or review the fork PR without the native stack UI.

---

## Graphite coexistence (`.graphite_repo_config`)

**Signal:** `.git/.graphite_repo_config` exists, and the user or agent also runs `gh stack`.

| Situation                 | Action                                                                          |
| ------------------------- | ------------------------------------------------------------------------------- |
| User wants Graphite       | Yield to the Graphite skill; do not run `gh stack` on that chain                |
| User wants native GitHub  | Use `gh stack`; avoid `gt submit` and `gt restack` on the same branches         |
| Both metadata files exist | Pick one source of truth per stack; mixing them produces divergent parent maps  |

The local Graphite cache is not the GitHub Stack object. `gt submit` does not replace `gh stack link` or `submit`.

---

## Local and remote topology diverge

**Signal:** `gh stack sync` prints both chains, exits 0, and prints `Sync aborted`.

- To keep the remote topology, run `gh stack unstack --local`, then `gh stack checkout <stack#>`.
- To keep the local topology, run `gh stack unstack`, then `gh stack submit --auto`.

Neither option deletes PRs or branches. Queued or merging PRs may stay stacked remotely until they clear.

---

## Branch in multiple stacks (exit 6)

```bash
gh stack checkout <branch-unique-to-intended-stack>
# or address by number: gh stack merge 7 --yes
```

---

## Stack file locked (exit 8)

Wait about 5 seconds and retry. If the lock persists, find the other `gh stack` process and stop it.

---

## Agent hung on a TUI

**Cause:** A bare `gh stack view`, `submit`, `modify`, `switch`, or `checkout` ran under a PTY.

Kill the hung process. Rerun with `view --json`, `submit --auto`, `merge --yes`, or a named target. Never run `modify` or `switch`.

---

## Signed commits and the UI "Rebase stack" button

A rebase from the GitHub UI may produce unsigned commits. Prefer a local `gh stack rebase` followed by `gh stack push`.

---

## A completed stack cannot grow

After the old stack has fully merged, `submit` on the remaining branches starts a new stack rooted at trunk. Verify the new stack number with `view --json`.

---

## Exit code cheat sheet

| Code | Meaning             | Recovery                                                    |
| ---- | ------------------- | ----------------------------------------------------------- |
| 2    | Not in a stack      | `init` / `checkout`                                         |
| 3    | Rebase conflict     | Continue or abort, as described above                       |
| 4    | GitHub API failure  | `gh auth status`; retry                                     |
| 5    | Bad arguments       | Fix the invocation; see `--help`                            |
| 6    | Ambiguous stack     | Check out a unique branch                                   |
| 7    | Rebase in progress  | `--continue` / `--abort`                                    |
| 8    | Lock                | Retry after about 5 seconds                                 |
| 9    | Feature unavailable | Manual fallback; tell the user                              |
| 10   | Modify recovery     | Humans: `modify --abort`. Agents: unstack and re-init       |

See also [danger.md](danger.md), [gh-stack-native.md](gh-stack-native.md), and [workflows.md](workflows.md).

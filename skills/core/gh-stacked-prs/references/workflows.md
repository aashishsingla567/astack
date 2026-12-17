# Stacked PR workflows (gh and git)

This file goes with `SKILL.md`. Prefer the native loops in [gh-stack-native.md](gh-stack-native.md).
This file covers the manual fallback (exit 9 or no extension) and the restack and land recipes that both paths share.
For failures, see [failure-modes.md](failure-modes.md).

## Prerequisites

```bash
git fetch origin
TRUNK="${TRUNK:-main}"
REPO=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')
```

Confirm authentication with `gh auth status`. Agents should use non-interactive flags.

If native stacks are available, prefer `gh stack init`, `add`, and `submit --auto`. If you still use
`gh pr create --base` as shown below, you must finish with `gh stack link` and verify with `view --json`.

## Create a stack of N PRs (manual fallback)

This example builds three PRs: types, then API, then UI. The native equivalent is `init`, `add`, then `submit --auto`.

```bash
git checkout "$TRUNK" && git pull --ff-only origin "$TRUNK"

# --- PR 1 (bottom) ---
git checkout -b feature/auth-01-types
# ... commits ...
git push -u origin HEAD
# Write /tmp/pr-body.md with a file-editing tool (stack context, depends-on, why, test plan)
gh pr create --base "$TRUNK" \
  --title "auth: 01 shared types" \
  --body-file /tmp/pr-body.md

# --- PR 2 ---
git checkout -b feature/auth-02-api
# ... commits ...
git push -u origin HEAD
gh pr create --draft --base feature/auth-01-types \
  --title "auth: 02 API" \
  --body-file /tmp/pr-body.md

# --- PR 3 (tip) ---
git checkout -b feature/auth-03-ui
# ... commits ...
git push -u origin HEAD
gh pr create --draft --base feature/auth-02-api \
  --title "auth: 03 UI" \
  --body-file /tmp/pr-body.md
```

Verify the bases. When native stacks are available, also verify stack membership:

```bash
gh pr list --json number,baseRefName,headRefName,isDraft,url \
  --jq '.[] | select(.headRefName|startswith("feature/auth-"))'
# If native available — REQUIRED (base chaining alone is not a stack):
gh stack link <bottomPr> <midPr> <tipPr> --remote origin
gh stack view --json
```

Expected bases: `main` is the base of `01-types`, `01-types` is the base of `02-api`, and `02-api` is the base of `03-ui`.

---

## Restack {#restack}

### When to restack

- Trunk gained commits.
- A downstack PR was amended or force-pushed.
- The bottom PR landed with a squash, and its children must sit on the new trunk.
- You rebased a middle branch, and its children are stale.

### Algorithm (strict order)

For branches `B1..Bn` with parents `P0=trunk, P1=B1, ...`:

```
for i in 1..n:
  record OLD = tip of Pi before rewrite (when Pi is being rewritten)
  checkout Bi
  if parent history rewritten:
    git rebase --onto Pi OLD Bi
  else:
    git rebase Pi
  resolve conflicts
  push --force-with-lease
  optionally: gh pr edit --base Pi if GitHub base drifted
```

### `--onto` cascade after amending the bottom

Record each old tip before you rewrite that branch.

```bash
git checkout feature-a
OLD_A=$(git rev-parse HEAD)
git commit --amend --no-edit
git push --force-with-lease

OLD_B=$(git rev-parse feature-b)  # record before rewriting B
git rebase --onto feature-a "$OLD_A" feature-b
git push --force-with-lease

git rebase --onto feature-b "$OLD_B" feature-c
git push --force-with-lease
```

If a conflict occurs, stop the loop. Do not rebase further upstack until you fix it.

### Surgical restack

If only the tip needs an update because the middle branch was pushed:

```bash
git checkout br-3
git rebase origin/br-2    # or --onto when br-2 was rewritten
git push --force-with-lease
```

Do not rewrite the whole stack when one surgical rebase is enough.

---

## Land bottom-up {#land-bottom-up}

### Why squash breaks naive merges

A squash merge creates a new commit on trunk. Upstack branches still contain the pre-squash commits. After you retarget each child, rebase it with `--onto` onto `origin/$TRUNK`.

### Critical order

1. Merge the bottom PR.
2. Run `gh pr edit <child> --base $TRUNK` before you delete the remote parent branch.
3. Rebase the child. Then delete the parent branch if you want to.

If you delete the base branch first, GitHub can auto-close the child PR.

### Steps

```bash
BOTTOM=101
CHILD=102
CHILD_BR=feature/auth-02-api
OLD_PARENT=$(git rev-parse origin/feature/auth-01-types)

gh pr checks "$BOTTOM"
gh pr view "$BOTTOM" --json reviewDecision,mergeable,baseRefName

# Merge only when user/policy allows
gh pr merge "$BOTTOM" --squash --delete-branch=false

# Retarget FIRST
gh pr edit "$CHILD" --base "$TRUNK"

git fetch origin
git checkout "$CHILD_BR"
git rebase --onto "origin/$TRUNK" "$OLD_PARENT" "$CHILD_BR"
git push --force-with-lease

gh pr ready "$CHILD"   # if it was draft
gh pr view "$CHILD" --json baseRefName,mergeable
gh pr checks "$CHILD"
```

Repeat for each layer. The child you just retargeted is now the new bottom.

---

## Insert a PR in the middle

```bash
git checkout feature/auth-01-types
git checkout -b feature/auth-01b-validation
# cherry-pick or commit the slice
git push -u origin HEAD
gh pr create --draft --base feature/auth-01-types ...

OLD_02_PARENT=$(git rev-parse feature/auth-01-types)
git checkout feature/auth-02-api
git rebase --onto feature/auth-01b-validation "$OLD_02_PARENT" feature/auth-02-api
git push --force-with-lease
gh pr edit <02-pr> --base feature/auth-01b-validation

git checkout feature/auth-03-ui
git rebase feature/auth-02-api
git push --force-with-lease
```

---

## Split one PR into two

```bash
git checkout br-fat
git reset HEAD~1          # or HEAD~N — keep changes unstaged
# Stage slice A → commit on br-fat (or new br-a)
# Remaining → checkout -b br-b from br-a; commit; push; gh pr create --draft --base br-a
```

Then update the bases of any former children.

---

## Reorder two adjacent PRs

This is high risk. The safer route: reset both branches to their common parent, re-apply the commits in the new order, push with `--force-with-lease`, and fix `--base` on both PRs. If you are unsure, create new branches and close the old PRs.

---

## Stack on someone else's PR

```bash
gh pr checkout <PR-NUMBER> -b peer-feature-a
git checkout -b my-feature-b peer-feature-a
# ... work ...
git push -u origin my-feature-b
gh pr create --draft --base peer-feature-a --title "Follow-on (on top of #123)" --body-file /tmp/pr-body.md
```

If the owner force-pushes `peer-feature-a`, cascade-rebase with `--onto`.

---

## Conflict playbook

1. Run `git status` and confirm that a rebase is in progress.
2. Open each unmerged path and resolve the conflict markers.
3. Run `git add` on every resolved path, including paths you resolved by deleting them.
4. Run `GIT_EDITOR=true git rebase --continue`.
5. If a commit is empty after resolution, run `git rebase --skip` only when that is intended.
6. If the rebase becomes unmanageable, run `git rebase --abort` and retry in smaller steps.

### "Already applied" or duplicate patches

After a squash land, a child rebased onto trunk may drop commits as empty. `--skip` is often correct.

### Unrelated conflicts from a broad restack

Rebase only the branches you own onto the intended parent. Do not rewrite sibling stacks.

---

## CI and review per layer

```bash
for pr in 101 102 103; do
  echo "=== $pr ==="
  gh pr checks "$pr" || true
  gh pr view "$pr" --json baseRefName,mergeable,reviewDecision \
    --jq '{base:.baseRefName,mergeable,review:.reviewDecision}'
done
```

When the bases are correct, reviewers see each diff against its declared base.

---

## Failure modes and recovery

| Failure                    | Cause                                        | Recovery                                                                    |
| -------------------------- | -------------------------------------------- | --------------------------------------------------------------------------- |
| Orphaned top (auto-closed) | Parent remote branch deleted before retarget | `gh pr edit child --base $TRUNK`; `gh pr reopen child`                      |
| Squash-merge divergence    | Child still has pre-squash parent commits    | `git rebase --onto origin/$TRUNK <old-parent-sha> child` and lease push     |
| Mid-stack conflict cascade | Lower layer conflicts with upper             | Sequential `--onto` from bottom to tip; resolve; continue                   |
| Checks on outdated base    | CI on an intermediate tip hides trunk breakage | Restack parents onto trunk; re-check each PR                              |
| Premature upper merge      | Tip merged before bottom                     | Keep upstack PRs draft; add branch protection on intermediates if needed    |
| Wrong base or huge diff    | History includes trunk commits               | Rebase onto the correct parent; `gh pr edit --base`                         |

---

## Recovery: force-push rejected

```bash
git fetch origin
git push --force-with-lease=refs/heads/br-2:refs/heads/br-2
# If still rejected, someone else pushed — coordinate; do not escalate to --force
```

---

## Close or abandon a middle branch

1. Make the grandparent the new parent of the children.
2. Run `gh pr edit <child> --base <grandparent>`.
3. Rebase the children onto the grandparent and push with `--force-with-lease`.
4. Run `gh pr close <middle>`. Delete the remote branch if you want to.

---

## Stack onto an existing tip

```bash
TIP=feature/existing-tip
git fetch origin "$TIP"
git checkout -B feature/my-followon "origin/$TIP"
# work, push
gh pr create --base "$TIP" ...
```

Follow-on work lands this way as a new stack layer without Graphite tracking.

# Stacked PR workflows (gh + git)

Companion to `SKILL.md`. Prefer **native** loops in [gh-stack-native.md](gh-stack-native.md).
This file is the **manual fallback** (exit 9 / no extension) plus shared restack/land recipes.
Failures: [failure-modes.md](failure-modes.md).

## Prerequisites

```bash
git fetch origin
TRUNK="${TRUNK:-dev}"
REPO=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')
```

Confirm authentication: `gh auth status`. Prefer non-interactive flags in agents.

**If native is available:** prefer `gh stack init` / `add` / `submit --auto`. If you still use
`gh pr create --base` below, you **MUST** finish with `gh stack link` and verify `view --json`.

## Create N-deep stack (manual fallback)

Goal: 3 PRs — types → API → UI. (Native equivalent: `init` → `add` → `submit --auto`.)

```bash
git checkout "$TRUNK" && git pull --ff-only "origin/$TRUNK"

# --- PR 1 (bottom) ---
git checkout -b aashish/auth-stack/01-types
# ... commits ...
git push -u origin HEAD
# Prefer Write tool for /tmp/pr-body.md (stack context, depends-on, why, test plan)
gh pr create --base "$TRUNK" \
  --title "auth-stack: 01 shared types" \
  --body-file /tmp/pr-body.md

# --- PR 2 ---
git checkout -b aashish/auth-stack/02-api
# ... commits ...
git push -u origin HEAD
gh pr create --draft --base aashish/auth-stack/01-types \
  --title "auth-stack: 02 API" \
  --body-file /tmp/pr-body.md

# --- PR 3 (tip) ---
git checkout -b aashish/auth-stack/03-ui
# ... commits ...
git push -u origin HEAD
gh pr create --draft --base aashish/auth-stack/02-api \
  --title "auth-stack: 03 UI" \
  --body-file /tmp/pr-body.md
```

Verify bases **and**, when native is available, stack membership:

```bash
gh pr list --json number,baseRefName,headRefName,isDraft,url \
  --jq '.[] | select(.headRefName|startswith("aashish/auth-stack/"))'
# If native available — REQUIRED (base chaining alone is not a stack):
gh stack link <bottomPr> <midPr> <tipPr> --remote origin
gh stack view --json
```

Expected bases: `dev` ← `01-types` ← `02-api` ← `03-ui`.

---

## Restack {#restack}

### When

- Trunk moved (`dev` gained commits)
- Downstack PR was amended / force-pushed
- Bottom PR landed (squash) and children must sit on new trunk
- You rebased a middle branch and children are stale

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

### `--onto` cascade after amending bottom

```bash
git checkout feature-a
OLD_A=$(git rev-parse HEAD)
git commit --amend --no-edit
git push --force-with-lease

git rebase --onto feature-a "$OLD_A" feature-b
git push --force-with-lease

OLD_B=$(git rev-parse origin/feature-b)  # if needed before rewriting B
git rebase --onto feature-b "$OLD_B" feature-c
git push --force-with-lease
```

Stop the loop on conflict; do not rebase further upstack until fixed.

### Surgical restack

If only tip needs updating because middle was pushed:

```bash
git checkout br-3
git rebase origin/br-2    # or --onto when br-2 was rewritten
git push --force-with-lease
```

Avoid rewriting the whole stack when a surgical rebase suffices.

---

## Land bottom-up {#land-bottom-up}

### Why squash breaks naive merges

Squash-merge creates a **new** commit on trunk. Upstack branches still contain the **pre-squash** commits. **Rebase `--onto`** children onto `origin/$TRUNK` after retargeting.

### Critical ordering

1. Merge bottom.
2. **`gh pr edit <child> --base $TRUNK` before deleting the remote parent branch.**
3. Then rebase child; then delete parent branch if desired.

Deleting the base branch first can auto-close the child PR.

### Steps

```bash
BOTTOM=2201
CHILD=2202
CHILD_BR=aashish/auth-stack/02-api
OLD_PARENT=$(git rev-parse origin/aashish/auth-stack/01-types)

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

Repeat: former tip’s parent is now the new bottom.

---

## Insert a PR in the middle

```bash
git checkout aashish/auth-stack/01-types
git checkout -b aashish/auth-stack/01b-validation
# cherry-pick or commit the slice
git push -u origin HEAD
gh pr create --draft --base aashish/auth-stack/01-types ...

OLD_02_PARENT=$(git rev-parse aashish/auth-stack/01-types)
git checkout aashish/auth-stack/02-api
git rebase --onto aashish/auth-stack/01b-validation "$OLD_02_PARENT" aashish/auth-stack/02-api
git push --force-with-lease
gh pr edit <02-pr> --base aashish/auth-stack/01b-validation

git checkout aashish/auth-stack/03-ui
git rebase aashish/auth-stack/02-api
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

Update any former children’s bases.

---

## Reorder two adjacent PRs

High risk. Prefer: reset both to common parent, re-apply commits in new order, force-with-lease, fix `--base` on both PRs. If unsure, create new branches and close old PRs.

---

## Stacking on someone else's PR

```bash
gh pr checkout <PR-NUMBER> -b peer-feature-a
git checkout -b my-feature-b peer-feature-a
# ... work ...
git push -u origin my-feature-b
gh pr create --draft --base peer-feature-a --title "Follow-on (on top of #123)" --body-file /tmp/pr-body.md
```

If they force-push `peer-feature-a`, cascade-rebase with `--onto`.

---

## Conflict playbook

1. `git status` — confirm `rebase in progress`.
2. Open each unmerged path; resolve markers.
3. `git add` all resolved paths (even if resolution = delete).
4. `GIT_EDITOR=true git rebase --continue`.
5. Empty after resolve: `git rebase --skip` only when intentional.
6. Catastrophic mess: `git rebase --abort` and retry with smaller steps.

### “Already applied” / duplicate patches

After squash land, rebasing a child onto trunk may drop commits as empty — `--skip` is often correct.

### Unrelated conflicts from overly broad restack

Rebase only the branches you own onto the intended parent; do not rewrite sibling stacks.

---

## CI and review per layer

```bash
for pr in 2201 2202 2203; do
  echo "=== $pr ==="
  gh pr checks "$pr" || true
  gh pr view "$pr" --json baseRefName,mergeable,reviewDecision \
    --jq '{base:.baseRefName,mergeable,review:.reviewDecision}'
done
```

Reviewers see **diff against declared base** when bases are correct.

---

## Failure modes & recovery

| Failure                    | Cause                                        | Recovery                                                                    |
| -------------------------- | -------------------------------------------- | --------------------------------------------------------------------------- |
| Orphaned top (auto-closed) | Parent remote branch deleted before retarget | `gh pr edit child --base $TRUNK`; `gh pr reopen child`                      |
| Squash-merge divergence    | Child still has pre-squash parent commits    | `git rebase --onto origin/$TRUNK <old-parent-sha> child` + force-with-lease |
| Mid-stack conflict cascade | Lower layer conflicts with upper             | Sequential `--onto` bottom→tip; resolve; continue                           |
| Checks on outdated base    | CI vs intermediate tip masks trunk breakage  | Restack parents onto trunk; re-check each PR                                |
| Premature upper merge      | Merged tip before bottom                     | Keep upstack draft; branch protection on intermediates if needed            |
| Wrong base / huge diff     | History includes trunk commits               | Rebase onto correct parent; `gh pr edit --base`                             |

---

## Recovery: force-push rejected

```bash
git fetch origin
git push --force-with-lease=refs/heads/br-2:refs/heads/br-2
# If still rejected, someone else pushed — coordinate; do not escalate to --force
```

---

## Closing / abandoning a middle branch

1. Decide new parent for children (grandparent).
2. `gh pr edit <child> --base <grandparent>`.
3. Rebase children onto grandparent; force-with-lease.
4. `gh pr close <middle>`; delete remote branch if desired.

---

## Stacking onto an existing tip (this repo pattern)

```bash
TIP=aashish/asset-view-parity-p3-po-generic
git fetch origin "$TIP"
git checkout -B aashish/my-followon "origin/$TIP"
# work, push
gh pr create --base "$TIP" ...
```

This is how follow-on work lands as a new stack layer without Graphite tracking.

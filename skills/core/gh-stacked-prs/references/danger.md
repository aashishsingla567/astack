# Dangerous operations & hard rules

Read before force-pushing, rebasing shared history, or merging stack bottoms.
Recovery recipes: [failure-modes.md](failure-modes.md).

## Never do these

0. **Claim native stack membership from `--base` / `baseRefName` alone**
   - `gh pr create --base` does not create a Stack. After dependent creates: `gh stack link` or `submit --auto`, then verify with `view --json` / GraphQL `.stack`.

1. **Force-push trunk**
   - Forbidden targets: `main`, `master`, `dev`, and any protected integration branch.
   - Includes: `git push --force`, `--force-with-lease`, `-f` to those refs.
   - If an agent is about to do this: **stop** and ask the user.

2. **Force-push without lease on collaborative feature branches**
   - Prefer `git push --force-with-lease` / `gh stack push`.
   - Bare `--force` can silently delete someone else’s commits.

3. **Rewrite history on a branch you do not own**
   - No rebase/force-push of coworkers’ in-flight branches without explicit approval.

4. **Land mid-stack or tip before bottom**
   - Native: use `gh stack merge` (merges contiguous unmerged prefix). Never `gh pr merge` on stacked PRs.
   - Manual: always land **bottom → tip**.

5. **Assume squash-merge preserves SHAs**
   - Native: `gh stack sync` after land. Manual: retarget + `rebase --onto` new trunk.

6. **Delete the remote parent branch before retargeting children** (manual path)
   - GitHub may **auto-close** upstack PRs (orphaned tops). Always `gh pr edit --base` first.

7. **Open every PR with `--base trunk`**
   - Reviewers see entire stack cumulative diffs; CI does not match dependency order.

8. **Continue upstack rebase after unresolved conflicts**
   - Abort or finish the current rebase first (`gh stack rebase --continue` / `--abort`).

9. **Amend commits already on trunk**
   - Only amend unpushed or exclusively owned feature-branch commits (then restack children).

10. **Run bare `gh stack` TUI commands in agents**
    - No bare `view` / `submit` / `merge` / `modify` / `switch`.

11. **Mix Graphite and `gh stack` on the same chain**
    - If `.graphite_repo_config` + user wants gt → Graphite skill only.

## Safe force-with-lease pattern

```bash
git push --force-with-lease origin HEAD
git push --force-with-lease=refs/heads/my-feature:refs/heads/my-feature
```

If rejected: `git fetch` and reconcile — do not escalate to `--force` unless the user explicitly orders it.

## Protected branch checklist (before any push)

```bash
br=$(git rev-parse --abbrev-ref HEAD)
case "$br" in
  main|master|dev) echo "REFUSING: will not force-push trunk"; exit 1 ;;
esac
```

## Merge permissions

- Do not merge unless the user asked **or** standing team rules say to.
- Native stacks: `gh stack merge <t> --yes [--squash]` only — never `gh pr merge`.
- Manual / standalone PRs: `gh pr merge` with method per **repo rules**.
- After merge: native `sync --prune`; manual retarget + restack remaining PRs.

## Worktrees & multiple checkouts

- Same branch in two worktrees blocks checkout/rebase.
- `git fetch --prune origin` before restacking.

## Incident: pushed to wrong base / wrong remote

1. Do not force-push trunk to “fix” it.
2. Open a revert PR onto trunk if bad commits landed.
3. For feature-branch mistakes: reset/rebase locally, force-with-lease that feature branch only, fix `gh pr edit --base`.

## Incident: leaked secrets in a stack commit

Follow org incident process. History rewrite of a **feature** branch may be required before merge; once on trunk, rotate secrets and revert — do not rewrite trunk.

## Agent stop conditions

Stop and report to the user when:

- Restack would require force-pushing trunk
- Lease push rejected and remote has unknown commits
- Merge of bottom PR fails checks/reviews and user did not waive
- Stack parentage is ambiguous without a map
- Retarget failed and child PR was auto-closed (recover with reopen + `--base`)
- Exit **9** (stacked PRs unavailable) and user expected native stacks
- Tip still missing from `view --json` / `.stack` after `link` attempt
- Cross-fork stack requested (unsupported)

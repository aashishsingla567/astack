# Dangerous operations and hard rules

Read this before you force-push, rebase shared history, or merge the bottom of a stack.
For recovery recipes, see [failure-modes.md](failure-modes.md).

## Never do these

0. **Claim native stack membership from `--base` or `baseRefName` alone.**
   `gh pr create --base` does not create a Stack. After you create dependent PRs, run `gh stack link` or `submit --auto`, then verify with `view --json` or GraphQL `.stack`.

1. **Force-push trunk.**
   - Forbidden targets: the repo default branch (often `main` or `master`) and any protected integration branch.
   - This covers `git push --force`, `--force-with-lease`, and `-f` to those refs.
   - If an agent is about to do this, it must stop and ask the user.

2. **Force-push a shared feature branch without a lease.**
   - Use `git push --force-with-lease` or `gh stack push`.
   - Bare `--force` can silently delete someone else's commits.

3. **Rewrite history on a branch you do not own.**
   Do not rebase or force-push a coworker's in-flight branch without explicit approval.

4. **Land the middle or tip of a stack before the bottom.**
   - Native: use `gh stack merge`, which merges the contiguous unmerged prefix. Never use `gh pr merge` on stacked PRs.
   - Manual: always land from bottom to tip.

5. **Assume a squash merge preserves SHAs.**
   Native: run `gh stack sync` after a land. Manual: retarget, then `rebase --onto` the new trunk.

6. **Delete the remote parent branch before you retarget its children (manual path).**
   GitHub may auto-close upstack PRs and leave orphaned tops. Always run `gh pr edit --base` first.

7. **Open every PR with `--base` set to trunk.**
   Reviewers then see the cumulative diff of the whole stack, and CI does not follow the dependency order.

8. **Continue an upstack rebase while conflicts are unresolved.**
   Finish or abort the current rebase first (`gh stack rebase --continue` or `--abort`).

9. **Amend commits that are already on trunk.**
   Amend only unpushed commits, or commits on a feature branch that only you own. Then restack the children.

10. **Run bare `gh stack` TUI commands in agents.**
    No bare `view`, `submit`, or `merge`, and no `modify` or `switch`.

11. **Mix Graphite and `gh stack` on the same chain.**
    If `.graphite_repo_config` exists and the user wants gt, use only the Graphite skill.

## Safe force-with-lease pattern

```bash
git push --force-with-lease origin HEAD
git push --force-with-lease=refs/heads/my-feature:refs/heads/my-feature
```

If the push is rejected, run `git fetch` and reconcile. Do not escalate to `--force` unless the user explicitly says to.

## Protected branch check (before any push)

```bash
br=$(git rev-parse --abbrev-ref HEAD)
trunk=$(gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name')
case "$br" in
  main|master|"$trunk") echo "REFUSING: will not force-push trunk"; exit 1 ;;
esac
```

## Merge permissions

- Do not merge unless the user asked or the team's standing rules say to.
- Native stacks: use only `gh stack merge <t> --yes [--squash]`. Never use `gh pr merge`.
- Manual or standalone PRs: use `gh pr merge` with the method the repo rules require.
- After a merge: native stacks run `sync --prune`. Manual stacks retarget and restack the remaining PRs.

## Worktrees and multiple checkouts

- A branch checked out in two worktrees blocks checkout and rebase.
- Run `git fetch --prune origin` before you restack.

## Incident: pushed to the wrong base or remote

1. Do not force-push trunk to fix it.
2. If bad commits landed on trunk, open a revert PR onto trunk.
3. For a mistake on a feature branch, reset or rebase locally, force-push that feature branch with a lease, and fix the PR with `gh pr edit --base`.

## Incident: leaked secret in a stack commit

Follow your organization's incident process. You may need to rewrite the history of a feature branch before it merges. Once the commit is on trunk, rotate the secret and revert. Do not rewrite trunk.

## Agent stop conditions

Stop and report to the user when:

- A restack would require a force-push to trunk.
- A lease push is rejected and the remote has unknown commits.
- The bottom PR fails checks or reviews and the user did not waive them.
- The stack's parentage is ambiguous and there is no branch map.
- A retarget failed and the child PR was auto-closed (recover with reopen and `--base`).
- The command exits 9 (stacked PRs unavailable) and the user expected native stacks.
- The tip is still missing from `view --json` or `.stack` after a `link` attempt.
- The user asks for a cross-fork stack, which is unsupported.

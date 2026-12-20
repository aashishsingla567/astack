---
name: gh-stacked-prs
description: >-
  Manage stacked PRs with native gh stack, or with git and gh pr create --base as
  a fallback. Use for multi-PR stacks, restack/sync, submit, bottom-up land,
  mid-stack amend, rebase --onto, retarget after squash, gh pr checks, dependent
  PRs, or Graphite commands (gt create/submit/restack).
---

# GitHub stacked PRs (`gh stack` and git)

Use native `gh stack` when it is available. Otherwise use `git` with `gh pr create --base`.
Trunk is the repo default branch (`gh repo view --json defaultBranchRef`) unless the user names another. Never force-push trunk.

GitHub also publishes an official agent skill: `gh skill install github/gh-stack`.

---

## Hard rules

These rules prevent a common agent bug: treating `gh pr create --base` as a native stack.

1. **`--base` does not make a native stack.**
   `gh pr create --base <parent>` only sets the PR base ref. It does not create or join a GitHub Stack object. Never call a PR "stacked" only because its `baseRefName` points at a parent branch.

2. **Every dependent PR must join the stack.** After a `gh pr create` that should be stacked, do one of these:
   - Create the PRs with `gh stack submit --auto` (preferred for new work).
   - Adopt the PR with `gh stack link <stack#> <pr#…> --remote origin`, or pass the PR or branch list from bottom to top.

   A dependent PR left with only `--base` is unfinished work.

3. **Verify before you call a PR stacked.** Use one or both:
   - `gh stack view --json` (or `--short`).
   - GraphQL `pullRequest.stack { number size entries { nodes { position pullRequest { number } } } }`.

   Confirm the stack number, size, and positions. `gh pr view --json` has no `stack` field, so do not invent one.

4. **Agents never run bare TUI commands.** Always use `view --json`, `submit --auto`, `merge … --yes`, and named `init`, `add`, or `checkout`. Never run bare `view`, `submit`, or `merge`, and never run `modify` or `switch`.

5. **Land native stacks with `gh stack merge <pr|stack#> --yes [--squash]`.** Never use `gh pr merge` on stacked PRs.

6. **Force-push only feature branches, with `--force-with-lease`.** Never force-push trunk.

---

## Example when a PR targets another feature branch

- **Bad** "PR #42 is stacked on #41." The agent checked only the base branch.
- **Good** "PR #42 targets #41's branch. I checked `gh stack view --json` and #42 is missing from the stack."

## Detect the capability first

```text
1. User wants Graphite AND .git/.graphite_repo_config exists → Graphite skill (yield)
2. Else: github/gh-stack installed + `gh stack view --json` exit ≠ 9 → native path
3. Else → manual git + gh pr --base (workflows.md)
```

Exit code 9 means stacked PRs are unavailable. Use the manual path and tell the user.

Graphite metadata (`.graphite_repo_config`) and `.git/gh-stack` can both exist. Do not mix `gt` and `gh stack` on the same branch chain unless the user explicitly chooses one.

---

## Decision tree

```text
Need a stack?
├─ New greenfield work
│  └─ gh stack init <b1> → commit → gh stack add <b2>… → gh stack submit --auto
│     → gh stack view --json  (verify size/positions)
│
├─ Grow existing native stack (new tip commits)
│  └─ gh stack checkout <stack#|bottom-pr> → gh stack add <tip>
│     → commit → gh stack submit --auto → view --json
│
├─ Adopt orphans (`--base`-only PRs / tip missing from stack UI)
│  └─ gh stack link <stack#> <pr#> [--remote origin]
│     OR  gh stack link <bottom-pr> <mid-pr> <tip-pr>   # bottom → tip
│     → view --json / GraphQL .stack  (MUST pass rule 3)
│
├─ Restack after trunk / parent moved
│  └─ native: gh stack sync  (or rebase → push)
│     manual: rebase --onto cascade + force-with-lease + gh pr edit --base
│
└─ Land bottom-up
   └─ native: gh stack merge <bottom-or-mid> --yes --squash → sync --prune
      manual: squash bottom → retarget child BEFORE deleting parent → --onto trunk
```

| Prefer native `gh stack`             | Prefer manual `gh` and `git`         | Prefer Graphite (`gt`)                      |
| ------------------------------------ | ------------------------------------ | ------------------------------------------- |
| Extension installed; exit is not 9   | Exit 9 or no extension               | `.graphite_repo_config` and user asks for gt |
| Auto-retarget, `sync` and `merge`    | Cross-fork; surgical `--onto` only   | Existing gt team flow                       |
| Same-repo linear stacks              | Teaching, or an explicit base        | None                                        |

---

## Native quick loop

```bash
gh stack init layer1
git add … && git commit -m "…"
gh stack add layer2
git add … && git commit -m "…"
gh stack submit --auto                 # drafts; polish: gh pr edit --body-file
gh stack view --json                   # MUST verify before saying stacked
# mid-fix: checkout owner → commit → gh stack rebase --upstack → gh stack push
gh stack sync                          # after trunk moves
gh stack merge <pr#> --yes --squash    # never bare gh pr merge
```

If the tip PR is missing from the stack UI, link it. This is the bug this skill exists to prevent.

```bash
gh stack link 7 104 --remote origin   # stack 7, then the new tip PR 104
gh stack view --json                  # tip PR listed; size increased
```

Details: [references/gh-stack-native.md](references/gh-stack-native.md).

---

## Manual path (fallback only)

```
trunk (main)
  └── pr-1  (base: trunk)     ← land first
        └── pr-2  (base: pr-1)
              └── pr-3  (base: pr-2)  ← tip
```

Keep a local map of each branch, its parent, and its PR number. Open each PR with the correct `--base`, and open upstack PRs with `--draft`.
If native stacks are available, still run `gh stack link` or `submit --auto` after you create the PRs. `--base` alone is not enough (hard rules 1 to 3).

| Goal                  | Action                                                                    |
| --------------------- | ------------------------------------------------------------------------- |
| Open dependent PR     | `gh pr create --base <parent>`, then `gh stack link` if native            |
| Restack after rewrite | `git rebase --onto <new> <old-tip> <child>` and `--force-with-lease`      |
| Land bottom (manual)  | Squash, retarget the child before deleting the parent, `--onto` trunk     |

More detail: [workflows.md](references/workflows.md) and [danger.md](references/danger.md).

---

## Failure modes (short)

| Failure                   | Signal                                                   | Fix                                                                               |
| ------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Tip missing from stack UI | `baseRefName` correct, but `.stack` null or view omits tip | `gh stack link <stack#> <pr#>`, then verify                                     |
| Mid-stack conflict        | rebase or sync exits 3                                   | Resolve, `git add`, `gh stack rebase --continue` (or `--abort`)                   |
| `needsRebase`             | view JSON or ⚠ icon                                      | `gh stack sync`, or `rebase` and `push`                                           |
| Squash-merge retarget     | Child still on old SHAs                                  | Native: `sync`. Manual: `--onto` trunk, retarget before deleting the parent       |
| Force-with-lease rejected | Push rejected                                            | Fetch and reconcile. Never escalate to bare `--force` without the user            |
| Merge queue eject         | A layer fails the queue                                  | Fix the PR, then re-queue the remaining stack                                     |
| Draft blocks merge        | A lower PR is a draft                                    | `gh pr ready` or `submit --auto --open`                                           |
| Cross-fork                | PR from another fork                                     | Unsupported. Use manual same-repo stacks only                                     |
| Graphite coexistence      | `.graphite_repo_config` exists                           | Pick one tool. Do not track the chain in both                                     |
| Exit 9                    | Feature off                                              | Manual path; tell the user                                                        |
| Agent hung on TUI         | Bare view or submit                                      | Kill it; rerun with `--json`, `--auto`, or `--yes`                                |

Full recipes: [failure-modes.md](references/failure-modes.md).

---

## Non-interactive flags for agents

| Always                                                  | Never                                      |
| ------------------------------------------------------- | ------------------------------------------ |
| `gh stack view --json`                                  | `gh stack view`                            |
| `gh stack submit --auto`                                | `gh stack submit`                          |
| `gh stack merge <t> --yes`                              | `gh pr merge` on stacked PRs; bare `merge` |
| `gh stack init <name…>` / `add <name>` / `checkout <t>` | bare init/add/checkout; `modify`; `switch` |

With more than one remote, pass `--remote origin` to push, submit, sync, rebase, and link unless `remote.pushDefault` is set.
For PR bodies, write the Markdown to a file such as `/tmp/pr-body.md` with your file-editing tool, then run `gh pr edit --body-file`. Markdown in shell heredocs breaks easily.

---

## Graphite to native or manual

| Graphite     | Native `gh stack`          | Manual fallback                                         |
| ------------ | -------------------------- | ------------------------------------------------------- |
| `gt create`  | `gh stack add` and commit  | `checkout -b`, `gh pr create --base`, then link         |
| `gt submit`  | `gh stack submit --auto`   | Push, create or update PRs, then link                   |
| `gt restack` | `gh stack rebase` / `sync` | `--onto` cascade and lease push                         |
| `gt ls`      | `gh stack view --json`     | Branch map and `gh pr list --json`                      |
| Land         | `gh stack merge --yes`     | Bottom-up `gh pr merge`, then retarget                  |

Full table: [graphite-cheatsheet.md](references/graphite-cheatsheet.md).

---

## Agent checklist

```
- [ ] Detection run (Graphite yield / native / manual)
- [ ] Created via submit --auto OR linked with gh stack link after pr create
- [ ] Verified: view --json and/or GraphQL .stack { number, size, positions }
- [ ] Did NOT claim stacked from baseRefName alone
- [ ] Non-interactive flags only (no TUI)
- [ ] Restacks bottom→tip; --force-with-lease only on feature branches
- [ ] Land: gh stack merge --yes (native) or retarget-before-delete (manual)
- [ ] No force-push to trunk
```

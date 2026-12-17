# Native GitHub stacks (`gh stack`)

Use this path when `github/gh-stack` is installed and stacked PRs are enabled (the exit code is not 9).
Otherwise use the manual workflows in `SKILL.md` and `workflows.md`.

## Key rule

`gh pr create --base` does not make a PR a member of a native stack. Prefer `init` and `add` followed by `submit --auto`, or adopt existing PRs with `gh stack link`. Verify with `view --json`, GraphQL `.stack`, or both, and check `number`, `size`, and each entry's `position`. Never call a PR stacked from `baseRefName` alone. `gh pr view --json` has no `stack` field.

## Install and set up

```bash
gh extension install github/gh-stack
gh skill install github/gh-stack          # official agent skill
git config rerere.enabled true
git config remote.pushDefault origin      # required if multiple remotes
```

Docs:

- https://docs.github.com/en/pull-requests/get-started/about-stacked-prs
- https://docs.github.com/en/pull-requests/get-started/stacked-prs-quickstart
- https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands
- https://docs.github.com/en/pull-requests/reference/use-other-tools-with-stacked-pull-requests
- https://github.com/github/gh-stack and https://gh.io/stacks
- Changelog: https://github.blog/changelog/2026-07-30-stacked-pull-requests-are-now-in-public-preview/

## Manual `--base` compared with native

|                     | Manual `--base`               | Native `gh stack`                       |
| ------------------- | ----------------------------- | --------------------------------------- |
| Stack object        | None                          | GitHub Stack (`stack.number`, UI map)   |
| CI and protections  | Against the intermediate base | Often against trunk (cumulative)        |
| After bottom merges | Manual retarget and `--onto`  | Auto-retarget                           |
| Sync and merge      | Done by hand                  | `sync` and `gh stack merge`             |
| Merge queue         | Uncoordinated                 | Ordered enqueue; an eject also ejects upstack |

Constraints: same repository only, linear stacks only (at most one parent and one child per layer), no GitHub Desktop support, and no cross-fork stacks.

## Agents and non-interactive use

`gh stack` opens a TUI when stdout is a TTY. Always pass these flags:

| Always                       | Never bare                          |
| ---------------------------- | ----------------------------------- |
| `gh stack view --json`       | `gh stack view`                     |
| `gh stack submit --auto`     | `gh stack submit`                   |
| `gh stack merge <t> --yes`   | bare merge; `gh pr merge` on stacks |
| `gh stack init <branch>…`    | `gh stack init`                     |
| `gh stack add <branch>`      | `gh stack add`                      |
| `gh stack checkout <target>` | bare checkout; `switch`; `modify`   |

With more than one remote, pass `--remote <name>` to `push`, `submit`, `sync`, `rebase`, and `link` unless `remote.pushDefault` is set.

## Command map

| Command                                             | Purpose                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| `gh stack init [branches…]`                         | New stack on trunk, or adopt existing branches                             |
| `gh stack add <branch>`                             | New layer on the current branch                                            |
| `gh stack submit [--auto] [--open]`                 | Push, open or update PRs, and create the Stack (`--open` makes non-drafts) |
| `gh stack view [--json\|--short]`                   | Hierarchy, PR state, `needsRebase`                                         |
| `gh stack link …`                                   | Create or update the Stack through the API, without local tracking        |
| `gh stack sync [--prune]`                           | Fetch, reconcile, rebase, push, refresh PR state                           |
| `gh stack rebase [--upstack] [--continue\|--abort]` | Cascading rebase                                                           |
| `gh stack push`                                     | Push all stack branches (with lease)                                       |
| `gh stack merge <t> [--yes] [--squash…]`            | Atomic merge of the target and every unmerged PR below it                  |
| `gh stack checkout <t>`                             | Switch to or download a stack                                              |
| `gh stack unstack [--local]`                        | Clear GitHub metadata, local metadata, or both                             |
| `gh stack up/down/top/bottom`                       | Navigate (safe for agents)                                                 |
| `gh stack switch` / `modify`                        | TUI only; agents must not use them                                         |

## Decide: new, grow, or adopt

```bash
# NEW
gh stack init auth
git add … && git commit -m "…"
gh stack add api && git commit -m "…"
gh stack submit --auto
gh stack view --json

# GROW existing (local tracking)
gh stack checkout <stack#>
gh stack add tip-layer
git add … && git commit -m "…"
gh stack submit --auto

# ADOPT orphans / tip missing from UI (no local tracking required)
gh stack link <stack#> <newPr#> --remote origin
# or bottom → tip:
gh stack link 41 42 43 --remote origin
gh stack view --json
```

`link` takes its arguments from bottom to top. If the first numeric argument matches an existing stack, `link` treats it as a stack number and appends the remaining arguments as the new tip. Updates are additive, so `link` never removes existing PRs. It also corrects wrong base branches. For full local tracking later, run `gh stack checkout <stack#>`, or `init` followed by `submit --auto`.

## Verify membership

```bash
gh stack view --json
# Expect tip PR in branches[].pr; note stack header via --short ("Stack #N")

gh api graphql -f query='
query($o:String!,$n:String!,$p:Int!) {
  repository(owner:$o,name:$n) {
    pullRequest(number:$p) {
      stack {
        number
        size
        baseRefName
        entries(first: 20) {
          nodes { position pullRequest { number } }
        }
      }
    }
  }
}' -F o=OWNER -F n=REPO -F p=TIP_PR
```

If `stack` is `null`, the PR is not on a native stack. Run `link` or `submit --auto`.

## Edit mid-stack, sync, and land

```bash
gh stack checkout <owner-layer>
git add … && git commit -m "…"
gh stack rebase --upstack
gh stack push --remote origin
gh stack top

gh stack sync                 # trunk moved
gh stack merge 42 --yes --squash
gh stack sync --prune
```

- Merges go bottom-up. A middle PR cannot land without the PRs below it.
- `merge 42` merges #42 and every unmerged PR beneath it, all or nothing.
- Never use `gh pr merge` on native stacks.

## Exit codes

| Code | Meaning               | Recovery                                        |
| ---- | --------------------- | ----------------------------------------------- |
| 2    | Not in a stack        | `init` / `checkout`                             |
| 3    | Rebase conflict       | Resolve, then `rebase --continue`; or `--abort` |
| 4    | API failure           | `gh auth status`; retry                         |
| 6    | Multi-stack ambiguity | Check out a unique branch                       |
| 7    | Rebase in progress    | `--continue` / `--abort`                        |
| 8    | Lock                  | Retry after about 5 seconds                     |
| 9    | Unavailable           | Manual fallback                                 |
| 10   | Modify recovery       | `modify --abort` (humans)                       |

A `sync` conflict restores the branches, then exits 3. A topology divergence exits 0 and prints `Sync aborted`. See [failure-modes.md](failure-modes.md).

## When to fall back to manual

- Exit code 9, or the extension is missing.
- Cross-fork stacks or non-linear stacks.
- A surgical single-branch `--onto` that does not need stack metadata.

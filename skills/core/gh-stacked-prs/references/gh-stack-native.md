# Native GitHub stacks (`gh stack`)

Use when `github/gh-stack` is installed and stacked PRs are enabled (exit ≠ 9).
Otherwise use manual workflows in `SKILL.md` + `workflows.md`.

## HARD LESSON

`gh pr create --base` ≠ native stack membership. Prefer `init`/`add` + `submit --auto`, or adopt with `gh stack link`. **Verify** with `view --json` and/or GraphQL `.stack` (`number`, `size`, entry `position`s). Never claim stacked from `baseRefName` alone. `gh pr view --json` has **no** `stack` field.

## Install / setup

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
- https://github.com/github/gh-stack · https://gh.io/stacks
- Changelog: https://github.blog/changelog/2026-07-30-stacked-pull-requests-are-now-in-public-preview/

## Manual `--base` vs native

|                     | Manual `--base`            | Native `gh stack`                     |
| ------------------- | -------------------------- | ------------------------------------- |
| Stack object        | None                       | GitHub Stack (`stack.number`, UI map) |
| CI / protections    | Intermediate base          | Often vs **trunk** (cumulative)       |
| After bottom merges | Manual retarget + `--onto` | Auto-retarget                         |
| Sync / merge        | Hand-rolled                | `sync` / `gh stack merge`             |
| Merge queue         | Uncoordinated              | Ordered enqueue / eject upstack       |

Constraints: **same-repo only**, **linear** (≤1 parent, ≤1 child), no Desktop, no cross-fork.

## Agent / non-interactive (critical)

`gh stack` opens TUIs when stdout is a TTY. Always pass flags:

| Always                       | Never bare                          |
| ---------------------------- | ----------------------------------- |
| `gh stack view --json`       | `gh stack view`                     |
| `gh stack submit --auto`     | `gh stack submit`                   |
| `gh stack merge <t> --yes`   | bare merge; `gh pr merge` on stacks |
| `gh stack init <branch>…`    | `gh stack init`                     |
| `gh stack add <branch>`      | `gh stack add`                      |
| `gh stack checkout <target>` | bare checkout; `switch`; `modify`   |

Multi-remote: `--remote <name>` on `push` / `submit` / `sync` / `rebase` / `link` unless `remote.pushDefault` set.

## Command map

| Command                                             | Purpose                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| `gh stack init [branches…]`                         | New stack on trunk (or adopt existing branches)                  |
| `gh stack add <branch>`                             | New layer on current branch                                      |
| `gh stack submit [--auto] [--open]`                 | Push + open/update PRs + **create Stack** (`--open` = non-draft) |
| `gh stack view [--json\|--short]`                   | Hierarchy / PR state / `needsRebase`                             |
| `gh stack link …`                                   | Create/update Stack via API **without** local tracking           |
| `gh stack sync [--prune]`                           | Fetch, reconcile, rebase, push, refresh PR state                 |
| `gh stack rebase [--upstack] [--continue\|--abort]` | Cascading rebase                                                 |
| `gh stack push`                                     | Push all stack branches (lease)                                  |
| `gh stack merge <t> [--yes] [--squash…]`            | Atomic merge of target + all unmerged below                      |
| `gh stack checkout <t>`                             | Switch / download stack                                          |
| `gh stack unstack [--local]`                        | Clear GitHub and/or local metadata                               |
| `gh stack up/down/top/bottom`                       | Navigate (agents OK)                                             |
| `gh stack switch` / `modify`                        | TUI only — agents must not use                                   |

## Decision: new / grow / adopt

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

`link` arguments are **bottom → top**. First numeric arg is treated as a **stack number** when it matches an existing stack (append remaining args as tip). Existing PRs are never removed — updates are additive. Wrong base branches are corrected. For full local tracking later: `gh stack checkout <stack#>` or `init` + `submit --auto`.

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

`stack: null` ⇒ not on a native stack — run `link` or `submit --auto`.

## Mid-edit / sync / land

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

- Merge is **bottom-up**; mid cannot land without below.
- `merge 42` merges #42 **and** every unmerged PR beneath it (all-or-nothing).
- Never use `gh pr merge` for native stacks.

## Exit codes

| Code | Meaning               | Recovery                                    |
| ---- | --------------------- | ------------------------------------------- |
| 2    | Not in a stack        | `init` / `checkout`                         |
| 3    | Rebase conflict       | resolve → `rebase --continue`; or `--abort` |
| 4    | API failure           | `gh auth status`; retry                     |
| 6    | Multi-stack ambiguity | checkout unique branch                      |
| 7    | Rebase in progress    | `--continue` / `--abort`                    |
| 8    | Lock                  | retry ~5s                                   |
| 9    | Unavailable           | **manual fallback**                         |
| 10   | Modify recovery       | `modify --abort` (humans)                   |

`sync` conflict → restore then exit 3. Topology divergence → exit 0 + `Sync aborted` — see [failure-modes.md](failure-modes.md).

## When to fall back to manual

- Exit **9** / extension missing
- Cross-fork or non-linear needs
- Surgical single-branch `--onto` without stack metadata

# Graphite (`gt`) to `gh stack` and `git` cheat sheet

Use the native column when detection selects `gh stack`. Use the manual column only for exit 9, cross-fork stacks, or a missing extension.

If `.git/.graphite_repo_config` exists and the user wants Graphite, yield to the Graphite skill. Do not track the same chain with both `gt` and `gh stack`.

## Navigation and visibility

| Graphite                            | Native `gh stack`                    | Manual                                                                                |
| ----------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------- |
| `gt ls`                             | `gh stack view --json`               | Text map, `gh pr list --json number,baseRefName,headRefName,url`, `git log --graph`   |
| `gt up` / `down` / `top` / `bottom` | Same under `gh stack`                | `git checkout` the child or parent from the map                                       |
| `gt checkout <br>`                  | `gh stack checkout <br\|pr\|stack#>` | `git checkout` / `gh pr checkout`                                                     |
| `gt branch info`                    | `view --json` and `gh pr view`       | `git status -sb`; `gh pr view --json baseRefName,headRefName,state`                   |

Agents never run bare `gh stack view` or `switch`, because both open a TUI.

## Create and submit

| Graphite                            | Native `gh stack`                                            | Manual                                                                       |
| ----------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `gt create name -m "msg"`           | `gh stack add name` and `git commit` (or `add -Am` for humans) | `git checkout -b`, commit, push, `gh pr create --base <parent>`            |
| `gt submit --no-interactive`        | `gh stack submit --auto`                                     | Push, then create or update PRs                                              |
| After create that should be stacked | `submit` already links it                                    | Must run `gh stack link` if native is available. `--base` alone is not a stack |
| `gt submit` (update)                | `gh stack submit --auto` / `push`                            | `git push` / `--force-with-lease`                                            |

## Modify and restack

| Graphite               | Native `gh stack`                                                   | Manual                                                     |
| ---------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `gt modify`            | Edit the owner layer, commit, `gh stack rebase --upstack`, `push`   | Amend or commit, lease push, `--onto` the children         |
| `gt restack`           | `gh stack rebase` / `gh stack sync`                                 | Rebase bottom to tip (`--onto` if rewritten), lease push   |
| `gt sync`              | `gh stack sync [--prune]`                                           | Fetch, rebase cascade, retarget bases                      |
| `gt track -p <parent>` | `unstack` and `init --base …`, or `link`                            | Rebase or `--onto`, then `gh pr edit --base`               |

## Move, delete, and land

| Graphite                 | Native `gh stack`                                                                              | Manual                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `gt move` / fold / split | No non-interactive `modify`. Run `unstack`, rewrite the ancestry, `init`, then `submit --auto` | Rebuild the commit ranges and bases                                               |
| `gt delete br -f`        | Close the PR; `unstack` and rebuild; never leave orphans                                       | `gh pr close`; delete the branch; retarget the children                           |
| Land bottom              | `gh stack merge <pr\|stack#> --yes [--squash]`                                                 | `gh pr merge --squash`, retarget before deleting the parent, `--onto` trunk       |

## PR descriptions

1. Write `/tmp/pr-body.md` with a file-editing tool.
2. Run `gh pr create --body-file /tmp/pr-body.md` or `gh pr edit --body-file /tmp/pr-body.md`.
3. Include the stack context, what the PR depends on, why it exists, and a test plan.

After `submit --auto`, fix weak auto-generated titles and bodies with `gh pr edit`.

## What changes with native stacks

You gain a Stack object and UI, auto-retarget after a land, `sync` and `merge`, branch protections evaluated against trunk, and merge-queue awareness.

You still must verify with `view --json` or GraphQL `.stack`. Never verify from `baseRefName` alone.

Details: [gh-stack-native.md](gh-stack-native.md) and [failure-modes.md](failure-modes.md).

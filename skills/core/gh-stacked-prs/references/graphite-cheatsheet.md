# Graphite (`gt`) → `gh stack` / `git` cheat sheet

Prefer the **Native** column when detection → `gh stack`. Use **Manual** only on exit 9 / cross-fork / no extension.

If `.git/.graphite_repo_config` exists **and** the user wants Graphite, yield to the Graphite skill — do not dual-track the same chain with `gt` and `gh stack`.

## Navigation & visibility

| Graphite                            | Native `gh stack`                    | Manual                                                                                |
| ----------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------- |
| `gt ls`                             | `gh stack view --json`               | Text map + `gh pr list --json number,baseRefName,headRefName,url` + `git log --graph` |
| `gt up` / `down` / `top` / `bottom` | Same under `gh stack`                | `git checkout` child/parent from map                                                  |
| `gt checkout <br>`                  | `gh stack checkout <br\|pr\|stack#>` | `git checkout` / `gh pr checkout`                                                     |
| `gt branch info`                    | `view --json` + `gh pr view`         | `git status -sb`; `gh pr view --json baseRefName,headRefName,state`                   |

Never bare `gh stack view` / `switch` in agents (TUI).

## Create & submit

| Graphite                            | Native `gh stack`                                            | Manual                                                                |
| ----------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `gt create name -m "msg"`           | `gh stack add name` + `git commit` (or `add -Am` for humans) | `git checkout -b` → commit → push → `gh pr create --base <parent>`    |
| `gt submit --no-interactive`        | `gh stack submit --auto`                                     | push + create/update PRs                                              |
| After create that should be stacked | Already linked by `submit`                                   | **MUST** `gh stack link` if native available — `--base` alone ≠ stack |
| `gt submit` (update)                | `gh stack submit --auto` / `push`                            | `git push` / `--force-with-lease`                                     |

## Modify & restack

| Graphite               | Native `gh stack`                                                | Manual                                            |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------------------------- |
| `gt modify`            | Edit owner layer → commit → `gh stack rebase --upstack` → `push` | amend/commit → lease push → `--onto` children     |
| `gt restack`           | `gh stack rebase` / `gh stack sync`                              | bottom→tip rebase (`--onto` if rewritten) + lease |
| `gt sync`              | `gh stack sync [--prune]`                                        | fetch + rebase cascade + retarget bases           |
| `gt track -p <parent>` | `unstack` + `init --base …` or `link`                            | rebase/`--onto` + `gh pr edit --base`             |

## Move / delete / land

| Graphite                 | Native `gh stack`                                                                     | Manual                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `gt move` / fold / split | No non-interactive `modify` — `unstack` → rewrite ancestry → `init` → `submit --auto` | Rebuild commit ranges + bases                                               |
| `gt delete br -f`        | Close PR; `unstack`/rebuild; never leave orphans                                      | `gh pr close`; delete branch; retarget children                             |
| Land bottom              | `gh stack merge <pr\|stack#> --yes [--squash]`                                        | `gh pr merge --squash` → retarget **before** delete parent → `--onto` trunk |

## PR descriptions

1. Write `/tmp/pr-body.md` with the Write tool
2. `gh pr create|edit --body-file /tmp/pr-body.md`
3. Include stack context, depends-on, why, test plan

After `submit --auto`, polish weak auto titles/bodies with `gh pr edit`.

## What changes with native stacks

You **gain**: Stack object/UI, auto-retarget after land, `sync`/`merge`, trunk-evaluated protections, merge-queue awareness.

You still **must** verify with `view --json` / GraphQL `.stack` — never from `baseRefName` alone.

Details: [gh-stack-native.md](gh-stack-native.md) · [failure-modes.md](failure-modes.md).

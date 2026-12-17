---
name: worktree-management
description: Create, find and remove git worktrees in this repo with git gtr, name branches to the repo pattern, and get env files, secrets, native dirs and pnpm deps into a new worktree. Load before creating a worktree or when one is missing .env files, certificates or node_modules.
---

# Worktrees with `git gtr`

The repo's worktree tool is `git gtr` (coderabbitai/git-worktree-runner), configured by `.gtrconfig` at the repo root. Other agents work in sibling worktrees at the same time, so stay inside yours.

## Branch names

Pattern: `<dev-name>/pr/<ENG-ticket>-<slug>`, ticket optional. Real examples: `bhupinder/pr/ENG-304-zoho-sign-client`, `sriram/pr/ENG-567-skills-organize`, `abhishek/pr/dynamic-cors-origins`. The README states it as `dev-name/purpose/ticket`. Use the user's own prefix (see their existing branches with `git branch -r --list 'origin/<name>/*'`). Do not invent a tool prefix such as `cursor/` or `t3/`, even though some old branches have one.

## Create

```bash
git gtr list --porcelain                                  # does one already exist?
git gtr new <dev-name>/pr/ENG-123-slug --porcelain        # new branch from origin/dev
```

- With no `--from`, gtr fetches and branches from `origin/dev` (the remote default branch). `--from dev` uses your local `dev`, which may be stale; avoid it.
- To stack on unmerged work: `--from <parent-branch>`, or `--from-current` to branch from the branch checked out where you run it. Nothing restacks this branch automatically when the parent merges; see the gh-stacked-prs skill.
- An existing branch, local or only on `origin`: `git gtr new <branch> --porcelain`. gtr checks out the local branch, or creates a tracking branch from `origin/<branch>`.
- A PR by number: `git gtr pr <number>`.
- `--porcelain` prints `path`, `branch` and `hook_status` records on stdout. Work only in the returned `path`. A non-zero exit means creation, copying or a hook failed.

Where it lands: `.gtrconfig` leaves `dir` unset, so worktrees go in `<repo-folder>-worktrees/` next to the main checkout, one folder per branch with `/` replaced by `-` (for example `source-worktrees/sriram-pr-ENG-567-skills-organize`). Get a path with `git gtr go <branch>`; `git gtr go 1` is the main checkout.

## What setup runs, and when it does not

`.gtrconfig` does three things on create (details and gaps: [references/setup.md](references/setup.md)):

1. Copies the root `pnpm-lock.yaml` from the main checkout (`[copy] include`).
2. Runs `lib/src/javascript/scripts/gtr-copy-env-files.sh`: env files, `.secrets/` dirs, and the mobile `ios/` and `android/` dirs.
3. Runs `pnpm install --frozen-lockfile` in `lib/src/javascript/` of the new worktree.

Hooks in `.gtrconfig` run only after a human has approved them with `git gtr trust`. Never run `git gtr trust` yourself; it authorizes code execution. Check `hook_status`:

- `ran`: setup done.
- `skipped-untrusted` or `partial`: tell the user, then do the setup by hand, from the new worktree:

```bash
MAIN=$(git worktree list --porcelain | sed -n '1s/^worktree //p')   # main checkout
REPO_ROOT="$MAIN" WORKTREE_PATH="$PWD" bash lib/src/javascript/scripts/gtr-copy-env-files.sh
(cd lib/src/javascript && pnpm install --frozen-lockfile)
```

The copy script never overwrites existing files and always exits 0, so it is safe to rerun.

## After creating

- `git status` may show the root `pnpm-lock.yaml` modified. That is the copy from the main checkout's branch overwriting this branch's tracked file. Restore it with `git checkout -- pnpm-lock.yaml` unless you meant to change it.
- Dev servers use fixed ports: the advisor-portal and user-portal `dev` scripts both bind 443, and Metro uses 8081. Another worktree may already hold them. Check before starting, and stop only processes you started, by PID.
- `apps/*/certificates/` (HTTPS dev certs) is gitignored and not copied. If an `https` dev script fails on a missing `.pem`, copy that folder from the main checkout.

## Shared Nx cache

Every worktree on this machine shares one Nx task cache and its index DB, at `~/.nx/<repo key>/cache` and `~/.nx/<repo key>/databases` (falling back to `<worktree>/.nx/cache` when `~/.nx` isn't writable or Nx cannot derive a workspace identity, such as a shallow clone with no git remote). A new worktree replays lint, typecheck and test results another worktree already produced. Confirm sharing by printing `node -p 'require("nx/src/utils/cache-directory").cacheDir'` from `lib/src/javascript` and checking it isn't under the worktree. Never run plain `nx reset` to fix one worktree: it clears the cache for all of them. Use `nx reset --only-daemon` for one worktree (or set `NX_CACHE_DIRECTORY` and `NX_WORKSPACE_DATA_DIRECTORY` to local paths first).

- Setting `NX_CACHE_DIRECTORY`, `NX_WORKSPACE_DATA_DIRECTORY`, `NX_PROJECT_GRAPH_CACHE_DIRECTORY`, or `cacheDirectory` in `nx.json` opts that run out of sharing. CI sets the first two on purpose.
- `nodeLinker: hoisted` lets Nx read which version of a package is hoisted from `node_modules` when the lockfile has multiple versions of that package, and `hoisted` makes which version sits at the top depend on install history. Two worktrees with the same lockfile but different install histories (one upgraded in place, one fresh) can hoist different versions and never share. If a worktree keeps missing what others hit, delete every `node_modules` under `lib/src/javascript` and run `pnpm install --frozen-lockfile` again. Fresh installs agree.

## Remove

Only when the user asks. `git gtr rm <branch>` removes the worktree and keeps the branch. Do not add `--force` (discards uncommitted work) or `--delete-branch`, and do not run `git gtr clean`, unless the user explicitly asked for that scope. Commit and push are separate decisions that need the user's ask.

## If gtr is missing

If `git gtr --version` fails, tell the user, then use plain git plus the same setup. From the main checkout:

```bash
git fetch origin
git worktree add --no-track -b <dev-name>/pr/ENG-123-slug ../source-worktrees/<folder> origin/dev
```

`--no-track` keeps `origin/dev` from becoming the new branch's upstream. Then run the copy script and `pnpm install` as above.

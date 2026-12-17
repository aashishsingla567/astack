# What worktree setup copies

Source of truth: `.gtrconfig` and `lib/src/javascript/scripts/gtr-copy-env-files.sh`. Read them if this page and they disagree.

## `[copy] include = pnpm-lock.yaml`

gtr matches this against the repo root, so only the root `pnpm-lock.yaml` (the CDK app's lockfile) is copied, and it replaces the tracked copy in the new worktree. The frontend lockfile, `lib/src/javascript/pnpm-lock.yaml`, comes from git.

## `gtr-copy-env-files.sh`

Needs `REPO_ROOT` (main checkout) and `WORKTREE_PATH` (new worktree). gtr exports both to hooks. The script is a no-op if either directory is missing.

Searches three roots, skipping anything under `node_modules`, `.git`, `.nx`, `.next` and `dist`:

- `lib/src/javascript`
- `lib/infra/apis`
- `lib/src/python`

In those roots it copies:

- Files named exactly `.env`, `.env.example`, `.env.local`, `.env.development`, `.env.development.local`, `.env.test`, `.env.test.local`, `.env.production`, `.env.production.local`, `.envrc`. Other names (for example `.env.staging`) are not copied.
- Every directory named `.secrets` (for example `apps/mobile/tf-mobile/.secrets`, which holds the Firebase files), copied whole.

It also copies `ios/` and `android/` for `apps/mobile/tf-mobile` and `apps/mobile/ui-mobile-storybook`, excluding `build/`, `Pods/`, `.gradle/`, `app/build/`, `.cxx/` and `DerivedData/`. After that, iOS needs `pod install` in `apps/mobile/tf-mobile/ios` before a native build; the script prints this hint.

Rules:

- Never overwrites anything that already exists in the worktree. To refresh a stale env file, delete it in the worktree and rerun the script.
- Per-file failures are warnings. The script exits 0 either way, so read its summary lines (`env files: N copied, N already present, N failed`).
- If tf-mobile's `.env.local`, `.secrets` or `ios` exist in the main checkout but not in the worktree afterwards, it prints the exact rerun command.

## Not copied by anything

- `apps/advisor-portal/certificates/` and `apps/user-portal/certificates/`: gitignored HTTPS dev certificates.
- Build outputs and caches (`.next`, `.nx`, `dist`, Pods, Gradle caches). These rebuild.
- Env files outside the three roots, including anything at the repo root.

## `pnpm install --frozen-lockfile`

Runs in `lib/src/javascript/` of the new worktree. It fails if `package.json` and the lockfile disagree on that branch; fix the branch, do not drop `--frozen-lockfile`. With current gtr, a failed hook makes `git gtr new` exit non-zero, even though the comment in `.gtrconfig` says gtr only warns. The worktree still exists; finish setup by hand.

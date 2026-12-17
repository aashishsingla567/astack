---
name: repo-doctor
description: Check local bun, git, and gh CLI prerequisites and minimum versions for astack using the isolated repo-doctor package.
---

# Repo doctor

Verify that `bun`, `git`, and `gh` are installed and meet the minimum versions required by this repository.

This skill is a thin wrapper around [packages/repo-doctor](../../../packages/repo-doctor). Keep dependency manifests and TypeScript source inside that package instead of adding code or `package.json` under `skills/`.

## Run the check

Run the human-readable report from `packages/repo-doctor`:

```bash
cd packages/repo-doctor
bun install --frozen-lockfile
bun run doctor
```

Pass `--json` when a script or agent needs structured output:

```bash
cd packages/repo-doctor
bun run doctor -- --json
```

You can also run all package doctor checks during skill installation:

```bash
bun scripts/install.ts --doctor --dry-run
bun scripts/install.ts --doctor
```

## Output and exit codes

- Exit code `0` means `bun`, `git`, and `gh` are present and meet their minimum required versions.
- Exit code `1` means at least one CLI tool is missing, returned an error, or is older than the minimum version.

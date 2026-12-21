---
name: repo-doctor
description: Use when checking whether local bun, git, and gh versions meet astack requirements or diagnosing broken local CLI setup.
---

# Repo doctor

Verify that `bun`, `git`, and `gh` are installed and meet the minimum versions that astack requires.

This skill is a thin wrapper around the `packages/repo-doctor` package. Keep dependency manifests and TypeScript source inside that package. Do not add code or a `package.json` under `skills/`.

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

You can also run every package doctor check during skill installation:

```bash
bun scripts/install.ts --doctor --dry-run
bun scripts/install.ts --doctor
```

## Example when checking GitHub access

- **Bad** "The doctor passed, so I can push to this repo."
- **Good** "The doctor confirmed the installed CLI versions. GitHub authentication and write access are still unchecked."

## Output and exit codes

- Exit code `0` means that `bun`, `git`, and `gh` are present and meet their minimum versions.
- Exit code `1` means that at least one CLI tool is missing, returned an error, or is older than its minimum version. An unknown flag also exits with `1`.

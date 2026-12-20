# automation-core

Shared automation helpers for Bun and Node. This package has no runtime dependencies.

- `automation-core/runtime` runs argument arrays without a shell, expands command placeholders, writes JSON atomically, hashes files, and runs every cleanup step.
- `automation-core/server` allocates loopback ports and checks whether an app responds.
- `automation-core/schema` validates data read from files, subprocesses, and browser reports.
- `automation-core/cli` parses flags and prints JSON. `automation-core/doctor` checks runtimes and external commands.

For development, run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test ./test/runtime.test.ts`, and `bun run doctor` here.

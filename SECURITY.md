# Security policy

## Reporting a vulnerability

Report suspected security issues privately through GitHub Security Advisories on `aashishsingla567/astack` rather than opening a public issue. Include reproduction steps, affected paths, and expected impact.

## Supply-chain rules

This repository enforces these controls across all skills, scripts, and packages:

1. **Pinned GitHub Actions.** Every action in `.github/workflows/` is pinned to a full 40-character commit SHA with a human-readable version comment.
2. **Release cooldown.** Every `bunfig.toml` sets `minimumReleaseAge = 604800` (7 days) so freshly published npm packages cannot enter lockfiles immediately.
3. **Isolated tool packages.** Skills never bundle `package.json`, `bun.lock`, or `node_modules` under `skills/`. Tooling with dependencies lives in isolated packages under `packages/<name>/` with their own lockfile and `doctor` check.
4. **Pinned external catalog.** Every entry in `catalog/recommended.json` is pinned to a full 40-character commit SHA or an immutable semver tag.
5. **Public-safe content.** No credentials, tokens, personal machine paths, or employer-specific details belong in any tracked file.

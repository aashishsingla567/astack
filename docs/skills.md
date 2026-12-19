# Skills

This index lists promoted skills from `skills/core/` and `skills/optional/`. Skills in `skills/drafts/` and `skills/deprecated/` are excluded until promoted.

## Install

Install promoted skills globally with the Skills CLI or the local installer script.

```bash
bunx skills add <owner>/astack -g
bun scripts/install.ts
bun scripts/install.ts --all
bun scripts/install.ts --skill <name>
```

Replace `<owner>` with the GitHub account or fork that hosts the copy you want to install.

## Core skills

| Skill | Description | Backing package |
| --- | --- | --- |
| [commit-message](../skills/core/commit-message/SKILL.md) | Write Conventional Commit messages from staged git changes with concise subjects and optional why bodies. Use when drafting commit messages or reviewing staged diffs. | None |
| [gh-stacked-prs](../skills/core/gh-stacked-prs/SKILL.md) | Manage stacked PRs with native gh stack, or with git and gh pr create --base as a fallback. Use for multi-PR stacks, restack/sync, submit, bottom-up land, mid-stack amend, rebase --onto, retarget after squash, gh pr checks, dependent PRs, or Graphite commands (gt create/submit/restack). | None |
| [mechanical-flow](../skills/core/mechanical-flow/SKILL.md) | Scripts first for bulk code changes. Find sites with rg and ast-grep, rewrite with codemods, prove it with a gate script, and send a model only the sites that need judgement. Use for renames, migrations, pattern replacements, audits, over about 10 sites, or before a subagent fan-out. | None |
| [tech-writing](../skills/core/tech-writing/SKILL.md) | Layered technical-writing standard that combines Diátaxis structure, Google developer style, STE rules, Global English syntax, and prose-unslop. Use proactively when writing or reviewing READMEs, docs, RFCs, ADRs, runbooks, architecture notes, PR descriptions, or commit messages. | None |
| [ts-discipline](../skills/core/ts-discipline/SKILL.md) | Strict TypeScript discipline: discriminated unions, branded types, constructive modeling, unknown over any, runtime schema parsing at boundaries, no unsafe casts (`as any`/`as never`/`!`), exhaustiveness checks, and honest tests. Use proactively when writing or reviewing .ts/.tsx files. | None |

## Optional skills

| Skill | Description | Backing package |
| --- | --- | --- |
| [babysit-pr](../skills/optional/babysit-pr/SKILL.md) | Monitor a GitHub pull request by polling CI checks, workflow runs, mergeability, and review comments until merged, closed, or blocked. Use when asked to watch a PR, diagnose CI failures, rerun flaky jobs, or handle review feedback. | [packages/babysit-pr](../packages/babysit-pr) |
| [network-devtools-scraping](../skills/optional/network-devtools-scraping/SKILL.md) | Scrape dynamic web apps (Facebook, LinkedIn, Twitter, SPAs) that load content through GraphQL or REST JSON APIs. Covers monitoring network requests, capturing response bodies, decoding Base64 payload IDs (such as Facebook permalinks), and extracting timestamps. | None |
| [pr-comment-resolver](../skills/optional/pr-comment-resolver/SKILL.md) | Audit every review thread and comment on a GitHub PR, check each against the code on the PR head, then post one status summary tagging the author and resolve the fixed threads. Load when asked to check, summarize or resolve PR review comments. | None |
| [product-video](../skills/optional/product-video/SKILL.md) | Make narrated product walkthrough MP4s from a Playwright scenario using ui-verify. Use when asked for a product video, demo or narrated walkthrough of a web flow. Records with Playwright's own screencast, then builds captions, chapters and loudness-normalised audio. | None |
| [repo-doctor](../skills/optional/repo-doctor/SKILL.md) | Check local bun, git, and gh CLI prerequisites and minimum versions for astack using the isolated repo-doctor package. | [packages/repo-doctor](../packages/repo-doctor) |
| [ui-verify](../skills/optional/ui-verify/SKILL.md) | Use ui-verify for web UI testing, browser regression checks, visual feedback, reproducing UI bugs, and recorded PR proof. Prefer it when the project runs isolated Playwright Chromium fixtures. Covers automated runs and manual Playwright sessions with video and trace evidence. | [packages/ui-verify](../packages/ui-verify) |

## Recommended external catalog

Third-party skills are pinned in [catalog/recommended.json](../catalog/recommended.json) instead of copied into `skills/`.

| Pack | Upstream repo | Pinned commit | Recommended skills | Notes |
| --- | --- | --- | --- | --- |
| `pstack` | [cursor/plugins](https://github.com/cursor/plugins) | `65f7ce609b20` | `poteto-mode`, `architect`, `interrogate`, `arena`, `blast-radius`, `unslop` | Lauren Tan's multi-model rigor, unslop prose, and review workflow pack. |
| `mattpocock-skills` | [mattpocock/skills](https://github.com/mattpocock/skills) | `4cf254eb8ad1` | `grill-me`, `to-spec`, `tdd` | Matt Pocock's agent skills collection with lifecycle buckets and Changesets. |
| `caveman` | [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman) | `c5fea1e0b4f1` | `caveman`, `caveman-commit`, `caveman-help`, `caveman-review`, `caveman-stats`, `cavecrew` | Ultra-compressed caveman communication and subagent delegation skills. |
| `find-skills` | [vercel-labs/skills](https://github.com/vercel-labs/skills) | `aa68c188ed11` | `find-skills` | Skill discovery helper for the open agent skills ecosystem. |
| `anthropic-skills` | [anthropics/skills](https://github.com/anthropics/skills) | `c82f95bc9d46` | `frontend-design`, `skill-creator` | Anthropic reference skills for distinctive frontend UI design and skill authoring. |
| `opum-test-skills` | [opum-ai/test-skills](https://github.com/opum-ai/test-skills) | `ce86886695e2` | `test-plan`, `test-audit`, `test-reduce` | Minimal subset for planning behavior-space test sets and auditing or pruning bloated suites. |
| `unslop` | [theclaymethod/unslop](https://github.com/theclaymethod/unslop) | `0f4a07f5ca8b` | `unslop` | Two-pass AI prose cleanup and human voice preservation (alternative to prose-unslop). |
| `tailwindcss` | [pedronauck/skills](https://github.com/pedronauck/skills) | `06478bc1c764` | `tailwindcss` | Community Tailwind CSS v4 skill focused on utility styling and semantic CSS tokens. |
| `chrome-devtools-mcp` | [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | `57eb74e3c917` | `chrome-devtools`, `a11y-debugging`, `debug-optimize-lcp`, `memory-leak-debugging` | Official Chrome DevTools MCP skills for browser debugging, accessibility, LCP, and memory leaks. |
| `gh-stack` | [github/gh-stack](https://github.com/github/gh-stack) | `2a49e6751238` | `gh-stack` | Official GitHub gh stack extension skill pinned to v0.3.0. |
| `tstack` | [t3dotgg/tstack](https://github.com/t3dotgg/tstack) | `b4260d887cf2` | `leaving-pr-comments` | Theo Browne's rule for agent-written GitHub comments: a note callout naming the model and the user, then a direct reply. |

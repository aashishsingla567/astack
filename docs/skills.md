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
| [commit-message](../skills/core/commit-message/SKILL.md) | Use when drafting a commit message from staged git changes or checking a commit subject and body before committing. | None |
| [gh-stacked-prs](../skills/core/gh-stacked-prs/SKILL.md) | Use when creating, restacking, syncing, amending, or rebasing dependent multi-PR stacks (gh stack, git rebase --onto, or Graphite gt commands). Not for standalone PRs. | None |
| [mechanical-flow](../skills/core/mechanical-flow/SKILL.md) | Use for bulk renames, migrations, codemods, pattern replacements, or audits touching more than ~10 sites, or before fanning out subagents over repetitive edits. | None |
| [tdd](../skills/core/tdd/SKILL.md) | Use when building features or fixing bugs test-first, writing or reviewing tests, checking for tautological or implementation-coupled assertions, or deciding when to mock. | None |
| [tech-writing](../skills/core/tech-writing/SKILL.md) | Use when writing or reviewing READMEs, docs, RFCs, ADRs, runbooks, architecture notes, or PR descriptions. Do not use for product UI copy. | None |
| [ts-discipline](../skills/core/ts-discipline/SKILL.md) | Use when writing, editing, refactoring, or reviewing .ts or .tsx files to design strict types, validate boundary data, and avoid unsafe casts. | None |

## Optional skills

| Skill | Description | Backing package |
| --- | --- | --- |
| [babysit-pr](../skills/optional/babysit-pr/SKILL.md) | Use when asked to watch or babysit an open GitHub PR until ready, monitor CI checks, diagnose failing or flaky runs, or track new review feedback. | [packages/babysit-pr](../packages/babysit-pr) |
| [network-devtools-scraping](../skills/optional/network-devtools-scraping/SKILL.md) | Use when scraping data from dynamic SPAs (such as Facebook, LinkedIn, or X) via browser network traffic or GraphQL/REST API responses instead of static HTML. | None |
| [pr-comment-resolver](../skills/optional/pr-comment-resolver/SKILL.md) | Use when asked to audit, check, summarize, or resolve inline review threads and comments on a GitHub pull request. Not for CI polling. | None |
| [product-video](../skills/optional/product-video/SKILL.md) | Use when asked to record or edit a web product demo, feature walkthrough, release clip, or narrated how-to video. Not for UI regression tests. | None |
| [repo-doctor](../skills/optional/repo-doctor/SKILL.md) | Use when checking whether local bun, git, and gh versions meet astack requirements or diagnosing broken local CLI setup. | [packages/repo-doctor](../packages/repo-doctor) |
| [ui-verify](../skills/optional/ui-verify/SKILL.md) | Use when reproducing a web UI bug, running browser regression checks, or recording video/trace PR proof for a web app with Playwright. Not for scripted marketing demos. | [packages/ui-verify](../packages/ui-verify) |

## Recommended external catalog

Third-party skills are pinned in [catalog/recommended.json](../catalog/recommended.json) instead of copied into `skills/`.

| Pack | Upstream repo | Pinned commit | Recommended skills | Notes |
| --- | --- | --- | --- | --- |
| `pstack` | [cursor/plugins](https://github.com/cursor/plugins) | `65f7ce609b20` | `poteto-mode`, `architect`, `interrogate`, `arena`, `blast-radius`, `unslop` | Lauren Tan's multi-model rigor, unslop prose, and review workflow pack. |
| `mattpocock-skills` | [mattpocock/skills](https://github.com/mattpocock/skills) | `4cf254eb8ad1` | `grill-me`, `to-spec` | Matt Pocock's agent skills collection with lifecycle buckets and Changesets (tdd is vendored in skills/core/tdd). |
| `caveman` | [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman) | `c5fea1e0b4f1` | `caveman`, `caveman-commit`, `caveman-help`, `caveman-review`, `caveman-stats`, `cavecrew` | Ultra-compressed caveman communication and subagent delegation skills. |
| `find-skills` | [vercel-labs/skills](https://github.com/vercel-labs/skills) | `aa68c188ed11` | `find-skills` | Skill discovery helper for the open agent skills ecosystem. |
| `anthropic-skills` | [anthropics/skills](https://github.com/anthropics/skills) | `c82f95bc9d46` | `frontend-design`, `skill-creator` | Anthropic reference skills for distinctive frontend UI design and skill authoring. |
| `opum-test-skills` | [opum-ai/test-skills](https://github.com/opum-ai/test-skills) | `ce86886695e2` | `test-plan`, `test-audit`, `test-reduce` | Minimal subset for planning behavior-space test sets and auditing or pruning bloated suites. |
| `unslop` | [theclaymethod/unslop](https://github.com/theclaymethod/unslop) | `0f4a07f5ca8b` | `unslop` | Two-pass AI prose cleanup and human voice preservation (alternative to prose-unslop). |
| `tailwindcss` | [pedronauck/skills](https://github.com/pedronauck/skills) | `06478bc1c764` | `tailwindcss` | Community Tailwind CSS v4 skill focused on utility styling and semantic CSS tokens. |
| `chrome-devtools-mcp` | [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | `57eb74e3c917` | `chrome-devtools`, `a11y-debugging`, `debug-optimize-lcp`, `memory-leak-debugging` | Official Chrome DevTools MCP skills for browser debugging, accessibility, LCP, and memory leaks. |
| `gh-stack` | [github/gh-stack](https://github.com/github/gh-stack) | `2a49e6751238` | `gh-stack` | Official GitHub gh stack extension skill pinned to v0.3.0. |
| `tstack` | [t3dotgg/tstack](https://github.com/t3dotgg/tstack) | `b4260d887cf2` | `leaving-pr-comments` | Theo Browne's rule for agent-written GitHub comments: a note callout naming the model and the user, then a direct reply. |

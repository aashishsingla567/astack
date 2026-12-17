---
name: gh-stacked-prs
description: >-
  Manage stacked PRs using native gh stack or manual git + gh pr create --base
  fallback. Use for multi-PR stacks, restack/sync, submit, bottom-up land,
  mid-stack amend, rebase --onto, retarget after squash, gh pr checks, dependent
  PRs, or Graphite commands (gt create/submit/restack).
---

# GitHub Stacked PRs (`gh stack` + git)

Prefer **native `gh stack`** when available; else **manual `git` + `gh pr --base`**.
**Trunk** = `dev` here unless the user names another. Never force-push trunk.

Canonical copy: `.cursor/skills/gh-stacked-prs/`. Mirror: `~/.cursor/skills/gh-stacked-prs/`.
Also: `gh skill install github/gh-stack` (official agent skill).

---

## HARD FAIL RULES (must follow)

These prevent the classic agent bug: treating `gh pr create --base` as a native stack.

1. **`--base` ≠ native stack membership.**  
   `gh pr create --base <parent>` only sets the PR base ref. It does **not** create or join a GitHub **Stack** object. Never claim “stacked” solely because `baseRefName` points at a parent branch.

2. **After any `gh pr create` that should be stacked, you MUST either:**
   - create via `gh stack submit --auto` (preferred greenfield), **or**
   - adopt with `gh stack link <stack#> <pr#…> --remote origin` (or bottom→top PR/branch list).  
     Leaving a dependent PR as `--base`-only is incomplete work.

3. **MUST verify before declaring “stacked”:**
   - `gh stack view --json` (or `--short`), **and/or**
   - GraphQL `pullRequest.stack { number size entries { nodes { position pullRequest { number } } } }`  
     Confirm **stack number**, **size**, and **positions**.  
     `gh pr view --json` has **no** `stack` field — do not invent one.

4. **Agents: never bare TUI commands.** Always:  
   `view --json`, `submit --auto`, `merge … --yes`, named `init`/`add`/`checkout`.  
   Never: bare `view`/`submit`/`merge`, `modify`, `switch`.

5. **Native land:** `gh stack merge <pr|stack#> --yes [--squash]` — never `gh pr merge` for stacked PRs.

6. **Force-push:** `--force-with-lease` on feature branches only; never trunk (`main`/`master`/`dev`).

---

## Capability detection (do this first)

```text
1. User wants Graphite AND .git/.graphite_repo_config exists → Graphite skill (yield)
2. Else: github/gh-stack installed + `gh stack view --json` exit ≠ 9 → native path
3. Else → manual git + gh pr --base (workflows.md)
```

Exit **9** = stacked PRs unavailable → manual fallback; tell the user.
Coexistence: Graphite metadata (`.graphite_repo_config`) and `.git/gh-stack` can both exist — do **not** mix `gt` and `gh stack` on the same branch chain unless the user explicitly chooses one.

---

## Decision tree

```text
Need a stack?
├─ New greenfield work
│  └─ gh stack init <b1> → commit → gh stack add <b2>… → gh stack submit --auto
│     → gh stack view --json  (verify size/positions)
│
├─ Grow existing native stack (new tip commits)
│  └─ gh stack checkout <stack#|bottom-pr> → gh stack add <tip>
│     → commit → gh stack submit --auto → view --json
│
├─ Adopt orphans (`--base`-only PRs / tip missing from stack UI)
│  └─ gh stack link <stack#> <pr#> [--remote origin]
│     OR  gh stack link <bottom-pr> <mid-pr> <tip-pr>   # bottom → tip
│     → view --json / GraphQL .stack  (MUST pass rule 3)
│
├─ Restack after trunk / parent moved
│  └─ native: gh stack sync  (or rebase → push)
│     manual: rebase --onto cascade + force-with-lease + gh pr edit --base
│
└─ Land bottom-up
   └─ native: gh stack merge <bottom-or-mid> --yes --squash → sync --prune
      manual: squash bottom → retarget child BEFORE deleting parent → --onto trunk
```

| Prefer native `gh stack`  | Prefer manual `gh`+`git`           | Prefer Graphite (`gt`)                 |
| ------------------------- | ---------------------------------- | -------------------------------------- |
| Extension OK; exit ≠ 9    | Exit 9 / no extension              | `.graphite_repo_config` + user asks gt |
| Auto-retarget, sync/merge | Cross-fork; surgical `--onto` only | Existing gt team flow                  |
| Same-repo linear stacks   | Teaching / explicit base           | —                                      |

---

## Native quick loop

```bash
gh stack init layer1
git add … && git commit -m "…"
gh stack add layer2
git add … && git commit -m "…"
gh stack submit --auto                 # drafts; polish: gh pr edit --body-file
gh stack view --json                   # MUST verify before saying stacked
# mid-fix: checkout owner → commit → gh stack rebase --upstack → gh stack push
gh stack sync                          # after trunk moves
gh stack merge <pr#> --yes --squash    # never bare gh pr merge
```

**Adopt tip missing from UI** (the bug this skill exists to prevent):

```bash
gh stack link 2294 2295 --remote origin   # stack# then new PR# (append tip)
gh stack view --json                      # tip PR listed; size increased
```

Details: [references/gh-stack-native.md](references/gh-stack-native.md).

---

## Manual path (fallback only)

```
trunk (dev)
  └── pr-1  (base: trunk)     ← land first
        └── pr-2  (base: pr-1)
              └── pr-3  (base: pr-2)  ← tip
```

Keep a local map (`branch → parent → PR#`). Open with correct `--base` (upstack `--draft`).
If native is available, **still** run `gh stack link` / `submit --auto` after create — `--base` alone is not enough (HARD FAIL #1–3).

| I want…               | Action                                                              |
| --------------------- | ------------------------------------------------------------------- |
| Open dependent PR     | `gh pr create --base <parent>` then **`gh stack link`** if native   |
| Restack after rewrite | `git rebase --onto <new> <old-tip> <child>` + `--force-with-lease`  |
| Land bottom (manual)  | squash → **retarget child before deleting parent** → `--onto` trunk |

Deep: [workflows.md](references/workflows.md) · [danger.md](references/danger.md).

---

## Failure modes (short)

| Failure                   | Signal                                              | Fix                                                                        |
| ------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------- |
| Tip missing from stack UI | `baseRefName` OK but `.stack` null / view omits tip | `gh stack link <stack#> <pr#>` → verify                                    |
| Mid-stack conflict        | rebase/sync exit **3**                              | resolve → `git add` → `gh stack rebase --continue` (or `--abort`)          |
| `needsRebase`             | view JSON / ⚠ icon                                  | `gh stack sync` or `rebase` + `push`                                       |
| Squash-merge retarget     | child still on old SHAs                             | native: `sync`; manual: `--onto` trunk + retarget **before** delete parent |
| Force-with-lease reject   | push rejected                                       | fetch; reconcile; never escalate to bare `--force` without user            |
| Merge queue eject         | layer fails queue                                   | fix PR; re-queue remaining stack                                           |
| Draft blocks merge        | lower PR draft                                      | `gh pr ready` / `submit --auto --open`                                     |
| Cross-fork                | other fork                                          | **unsupported** — manual same-repo only                                    |
| Graphite coexistence      | `.graphite_repo_config`                             | pick **one** tool; don’t dual-track                                        |
| Exit 9                    | feature off                                         | manual path; tell user                                                     |
| Agent hung on TUI         | bare view/submit                                    | kill; rerun with `--json` / `--auto` / `--yes`                             |

Full recipes: [failure-modes.md](references/failure-modes.md).

---

## Agent non-interactive flags

| Always                                                  | Never                                      |
| ------------------------------------------------------- | ------------------------------------------ |
| `gh stack view --json`                                  | `gh stack view`                            |
| `gh stack submit --auto`                                | `gh stack submit`                          |
| `gh stack merge <t> --yes`                              | `gh pr merge` on stacked PRs; bare `merge` |
| `gh stack init <name…>` / `add <name>` / `checkout <t>` | bare init/add/checkout; `modify`; `switch` |

Multi-remote: pass `--remote origin` on push/submit/sync/rebase/link unless `remote.pushDefault` is set.
PR bodies: Write tool → `/tmp/pr-body.md` → `gh pr edit --body-file` (avoid markdown in shell heredocs).

---

## Graphite → native / manual

| Graphite     | Native `gh stack`          | Manual fallback                                  |
| ------------ | -------------------------- | ------------------------------------------------ |
| `gt create`  | `gh stack add` + commit    | `checkout -b` + `gh pr create --base` + **link** |
| `gt submit`  | `gh stack submit --auto`   | push + create/update PRs + **link**              |
| `gt restack` | `gh stack rebase` / `sync` | `--onto` cascade + lease push                    |
| `gt ls`      | `gh stack view --json`     | map + `gh pr list --json`                        |
| Land         | `gh stack merge --yes`     | bottom-up `gh pr merge` + retarget               |

Full: [graphite-cheatsheet.md](references/graphite-cheatsheet.md).

---

## Agent checklist

```
- [ ] Detection run (Graphite yield / native / manual)
- [ ] Created via submit --auto OR linked with gh stack link after pr create
- [ ] Verified: view --json and/or GraphQL .stack { number, size, positions }
- [ ] Did NOT claim stacked from baseRefName alone
- [ ] Non-interactive flags only (no TUI)
- [ ] Restacks bottom→tip; --force-with-lease only on feature branches
- [ ] Land: gh stack merge --yes (native) or retarget-before-delete (manual)
- [ ] No force-push to trunk
```

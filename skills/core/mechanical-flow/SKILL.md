---
name: mechanical-flow
description: >
  Template for long or many-item agent jobs: scoped trial, script gate, one fixed
  loop brief for cheap subagents, count-only reports. Use before any task over 10
  items or any subagent fan-out, so a script verifies work instead of the
  orchestrator re-reading every result.
---

# Mechanical flow

Gate first, model second, counts only. Scratch files live outside the repo (`mktemp -d`), never committed.

## Use when

- More than 10 items (files, sheets, routes, findings) share one procedure.
- You would fan out to subagents.

Skip it for a handful of edits: do them inline.

## Steps

1. **Predicate.** One sentence: what "item done" means, checkable by a command.
2. **Gate.** Copy [references/gate.template.sh](./references/gate.template.sh) to the scratch dir. Fill `check_item` with what a script can decide (`tsc`, `rg`, an AST walk, a count). Output is one TSV line per finding: `LEVEL<TAB>check<TAB>where<TAB>message`. Exit 1 on any ERROR, a crashed check or an unedited stub. Give each agent its own `OUT_DIR` (`mktemp -d`); the gate refuses to run without one, and prints each item's TSV path.
3. **Trial.** Run the gate and the loop on 1–2 items with the cheapest mechanism. Note wall time and tokens. Fix the gate or the brief, then continue. Stop if the trial shows the process is wrong.
4. **Choose the mechanism.**
   - Uniform edit: script (AST or regex), dry-run first, then apply.
   - Per-item judgement with a fixed fix per error class: loop brief, run by haiku or sonnet subagents.
   - Design or ambiguity: main thread.
5. **Loop brief.** Copy [references/loop-brief.template.md](./references/loop-brief.template.md), fill the fix table, and pass the same file to every agent. Do not paraphrase it per agent.
6. **Run.** Agents loop gate, fix, gate until 0 errors (capped rounds), then return one result line per item.
7. **Accept.** The orchestrator reruns the gate over all items and reads the counts. A result with no passing gate is a gap, not a pass. Do not re-read narratives.

## Report format

```
<item>\terrors=<n>\twarns=<n>\trounds=<n>\tunresolved=<short list or ->
```

No prose. One line per item.

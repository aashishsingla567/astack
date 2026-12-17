---
name: mechanical-flow
description: >
  Template for long or many-item agent jobs: scoped trial, script gate, one fixed
  loop brief for cheap subagents, and count-only reports. Use before any task over
  10 items or any subagent fan-out, so a script verifies the work instead of the
  orchestrator re-reading every result.
---

# Mechanical flow

Build the gate before you pick a model, and accept work by counts only. Keep scratch files outside the repo in a `mktemp -d` directory and never commit them.

## Use when

- More than 10 items (files, routes, pages, findings) share one procedure.
- You would fan out to subagents.

For a handful of edits, skip this flow and make the edits inline.

## Steps

1. **Predicate.** Write one sentence that says what "item done" means. A command must be able to check it.
2. **Gate.** Copy [references/gate.template.sh](./references/gate.template.sh) to the scratch directory. Fill `check_item` with what a script can decide (`tsc`, `rg`, an AST walk, a count). The gate writes one TSV line per finding: `LEVEL<TAB>check<TAB>where<TAB>message`. It exits 1 on any ERROR, a crashed check, or an unedited stub. Give each agent its own `OUT_DIR` (`mktemp -d`). The gate refuses to run without one and prints each item's TSV path.
3. **Trial.** Run the gate and the loop on one or two items with the cheapest mechanism. Note the wall time and tokens. Fix the gate or the brief, then continue. Stop if the trial shows that the process is wrong.
4. **Choose the mechanism.**
   - For a uniform edit, write a script (AST or regex). Dry-run it first, then apply it.
   - For per-item judgement with one fixed fix per error class, use the loop brief, run by subagents on a cheap, fast model.
   - Keep design questions and ambiguous items in the main thread.
5. **Loop brief.** Copy [references/loop-brief.template.md](./references/loop-brief.template.md), fill the fix table, and pass the same file to every agent. Do not paraphrase it per agent.
6. **Run.** Each agent loops gate, fix, and gate until it reaches 0 errors or the round cap. It then returns one result line per item.
7. **Accept.** The orchestrator reruns the gate over all items and reads the counts. Count a result without a passing gate as a gap. Do not re-read narratives.

## Report format

```
<item>\terrors=<n>\twarns=<n>\trounds=<n>\tunresolved=<short list or ->
```

Write one line per item and no prose.

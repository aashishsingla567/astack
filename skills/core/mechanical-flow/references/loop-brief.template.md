# Residue brief: <task name>

A codemod already made every mechanical edit. Each item below needs a judgement the codemod could not make. Follow this procedure exactly. Finish one item before you start the next.

**Items:** <list from the skip log and gate output, grouped by file>

**Edit only:** <paths you may edit>. Do not edit the gate, this brief, or any file outside your item list. Do not run git.

## Loop, per item

1. **Gate.** Create one scratch directory with `mktemp -d` and reuse it. Run `OUT_DIR=<that directory> <gate command> <item>`. The gate prints one tab-separated line for the item, and the last field of that line is a TSV file path. Read that file. Each of its lines is `LEVEL<TAB>check<TAB>where<TAB>message`. The message can contain spaces, so split on tabs only.
2. **Fix every ERROR** with the fixed action for its check:

   | Check     | Fix                |
   | --------- | ------------------ |
   | `<check>` | <one fixed action> |

   If no row matches an error's check, stop work on that item and write that check in the item's `unresolved` field.
3. **Resolve WARNs.** Fix each WARN, or write its check and a short reason in the item's `unresolved` field. Do not add code comments to explain a warning.
4. Rerun the gate. Repeat steps 2 and 3 until there are 0 errors, for at most <N> rounds.
5. **Judgement check, once.** <the one question the gate cannot answer, for example "does the caller still get the value it used before?">
6. Append one result line to `<results file>`, where each `\t` is one tab character:
   `<item>\terrors=<n>\twarns=<n>\trounds=<n>\tunresolved=<short list or ->`

## Keep the work small

- Find code with `rg` or `ast-grep`, then read a line range around each hit. Never read whole files.
- Never run search-and-replace across files. If many items need the same edit, write "mechanical" in their `unresolved` field, so the orchestrator can write a codemod.
- Do not print edited files back.

## Final reply

Reply with the result lines only, without narrative.

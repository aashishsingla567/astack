# Loop brief: <task name> (fixed procedure; do not deviate)

You process ONE item at a time from your task, finishing each before the next.

**Edit only:** <paths you may edit>. Do not edit the gate, this brief, or other items. Do not run git.

## Loop, per item

1. **Gate.** Run `OUT_DIR=<your own mktemp -d> <gate command> <item>`, then read the TSV whose path the gate prints on the item's line. Each line is `LEVEL<TAB>check<TAB>where<TAB>message`, tab-separated; the message can contain spaces, so split on tabs only.
2. **Fix every ERROR** with the fixed fix for its check:

   | Check     | Fix                |
   | --------- | ------------------ |
   | `<check>` | <one fixed action> |

3. **Resolve WARNs.** Fix, or write the reason in a comment on that line.
4. Rerun the gate. Repeat steps 2–3 until 0 errors, at most <N> rounds.
5. **Semantic check, once.** <the one thing the gate cannot see>.
6. Append one result line to `<results file>`:
   `<item>\terrors=<n>\twarns=<n>\trounds=<n>\tunresolved=<short list or ->`

## Keep context small

- Grep, then read a line range around a hit. Never read whole files.
- Do not print edited files back.

## Final reply

The result lines only. No narrative.

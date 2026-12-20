---
name: mechanical-flow
description: >
  Scripts first for bulk code changes. Find sites with rg and ast-grep, rewrite
  with codemods, prove it with a gate script, and send a model only the sites
  that need judgement. Use for renames, migrations, pattern replacements, audits,
  over about 10 sites, or before a subagent fan-out.
---

# Mechanical flow

Scripts do the mechanical work and models do the judgement. A codemod that rewrites 400 call sites runs in seconds and gives the same result every time, and a rerun of the inventory query proves that no sites are left. A model that makes the same edits reads every file, can edit each site differently, and needs its work checked again. Give a model only the sites where the right edit depends on what the code means.

## Use when

- The same change applies at more than about 10 sites.
- You are about to fan out subagents over a list of items.
- An audit needs a complete list rather than a sample.

For fewer than about 10 edits, make the edits inline and skip this flow.

## Steps

1. **Define done.** Write "done" as a command. Examples are an inventory query whose only matches are logged skips, a clean typecheck, or a gate that exits 0.
2. **Inventory by script.** Find every site with `rg` for text or `ast-grep` for code shape. Save the result as TSV or JSON in a scratch directory (`mktemp -d`) and count it per pattern. Never ask a model to find sites.
3. **Bucket by shape.** Group the sites by code shape, such as the call form or how the result is used. A bucket is mechanical when one fixed rewrite is always right for it. A bucket needs judgement when the right edit depends on context. If you cannot assign a shape to either bucket, read three to five samples. The query is usually too loose, so tighten it and run the inventory again.
4. **Codemod the mechanical buckets.** Start from a clean working tree (`git status --porcelain` prints nothing), so that `git diff --stat` shows only the codemod and `git restore .` undoes a bad run. Pick the tool from [Pick the tool](#pick-the-tool). Dry-run the codemod on one or two files and read the diff. Then apply it everywhere, run the repo formatter, and rerun the inventory. The only matches left must be the sites in the skip log.
5. **Gate.** Copy [references/gate.template.sh](references/gate.template.sh) to the scratch directory and fill in `check_item`. Check each item for remaining inventory matches, lint errors in its files, and failures in the tests that cover it. Run the typecheck once over the whole project after the gate passes, because one file's types depend on others.
6. **Send the residue to a model.** The residue is the codemod's skip log plus whatever the gate still flags. Give it to subagents with [references/loop-brief.template.md](references/loop-brief.template.md) and use the cheapest model that handles the judgement. Handle design questions and ambiguous items yourself.
7. **Accept by counts.** Rerun the gate over every item and read the error and warning counts. An item whose gate fails is not done, whatever the agent reports. Read a sample of the diff, not every agent's narrative.

When you commit, commit the codemod output separately from the residue edits. Put the codemod command in the commit message so a reviewer can rerun the command instead of reading every line.

## Example when replacing a logger

- **Bad** Replace every `oldLog(event)` with `logger.info(event)`, including `return oldLog(event)`. The new logger returns nothing.
- **Good** Rewrite standalone calls. Log the return statement as a skip and check what its callers expect before changing it.

## Pick the tool

| Job | Tool |
| --- | --- |
| Find a literal string or identifier | `rg -n`, `rg -l` (files), `rg -c` (counts) |
| Find code by shape: calls, imports, JSX props | `ast-grep run -p '<pattern>' --json=stream` |
| Rewrite one syntactic shape | an `ast-grep` rule with `fix`, applied with `-U` |
| Rewrite that needs types, scopes, or cross-file references (TS and JS) | a `ts-morph` script |
| Syntax-only transform in an existing jscodeshift setup | `jscodeshift -t <transform> --fail-on-error --dry --print` |
| Rewrite Python | LibCST, which keeps comments and formatting |
| Read Python structure without writing | the `ast` module (it drops comments, so never write with it) |
| A lint rule with an autofix already exists | `eslint --fix`, `ruff check --fix` |
| Edit JSON | `jq` into a temp file, then `mv` it over the original |
| Edit YAML | `yq` |
| Edit JSON with comments, such as `tsconfig.json` | a comment-preserving parser or the AST tools above, never `jq` |
| Change text that has no syntax meaning, such as a URL or version string | `sed -i` or `perl -pi -e`, after you read every `rg` hit |
| Rename or move a file | `git mv`, then a codemod for the import paths |

[references/tooling.md](references/tooling.md) walks through one full migration with these tools, including every command.

## Codemod rules

- Use an AST tool whenever the change depends on syntax. A regex misses multi-line calls and matches inside comments and strings.
- Dry-run first. `ast-grep` without `-U` prints a diff, and `jscodeshift --dry --print` prints the result without writing. Give your own scripts a `--dry` flag.
- Make every codemod idempotent. A second run must change nothing.
- Log each site you skip as one TSV line with its file, line, and reason. Never guess at a site. The skip log is the residue list for step 6. An ast-grep rule without a `fix` makes a good skip log.
- Expect follow-up breakage, such as an import that is now unused or a new name that is not imported yet. Let the gate find it, then fix it with a second small codemod.
- Keep codemods in the scratch directory unless the repo keeps codemods in its tree.

## Traps

- A gate that cannot run must fail. A missing binary or a missing file turns a count pipeline into 0, which reads as a pass. The gate template checks its tools before it runs, and `check_item` must report a missing input as an error.
- `ast-grep -l ts` matches only `.ts` files and `-l tsx` only `.tsx`. With `ast-grep run`, omit `-l` and ast-grep picks the language from each file's extension. A rule file needs a `language`, so put one rule per language in the file, separated by `---`.
- `$A` matches exactly one node and `$$$A` matches zero or more. The pattern `f($A, $$$REST)` misses every call with a single argument, so use `f($$$ARGS)` when the argument count varies.
- `rg` and `ast-grep` skip hidden and gitignored files. When the change can reach config or dot-directories, inventory with `rg --hidden --no-ignore` and `ast-grep run --no-ignore hidden --no-ignore vcs`.
- A name pattern misses aliases (`import { oldLog as log }`) and namespace calls (`L.oldLog()`). Inventory the imports of the symbol as well as its call sites.
- `jscodeshift` exits 0 when files fail to parse. Pass `--fail-on-error`, and use `--parser=ts` for `.ts` files, because the tsx parser rejects `<T>x` casts.
- `jq '...' f.json > f.json` empties the file, because the shell truncates it before `jq` reads it. Write to a temp file and `mv` it.
- On many Linux systems `sg` is the switch-group command, not ast-grep. Call `ast-grep` by its full name.
- A count of 0 only proves something if the query can match. Before you trust a 0, run the query once on a file where you know it matches.

## Model residue

- Pass the same brief file to every agent. Do not paraphrase it per agent.
- Fill the brief's fix table with one fixed action per gate check. An agent returns any item that needs a new kind of fix to you as unresolved.
- Build each agent's item list from the skip log and the gate output, grouped by file.
- Agents never run search-and-replace across files and never read whole files. Bulk edits belong in a codemod.

## Agent result format

Each agent appends one line per item to the results file and writes no prose. Each `\t` is one tab character. The loop brief contains the same format.

```
<item>\terrors=<n>\twarns=<n>\trounds=<n>\tunresolved=<short list or ->
```

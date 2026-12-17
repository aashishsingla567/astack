# Worked example: replace a logger call across a TypeScript repo

This example replaces `oldLog(...)` with `logger.info(...)` in `.ts` and `.tsx` files. A call used as a statement is mechanical. A call whose return value is used needs judgement, because `logger.info` may return something different, so the codemod skips it and logs it. The example follows the steps in [SKILL.md](../SKILL.md). Every command was tested with ast-grep 0.51, jscodeshift 17, and ts-morph 28. Install the tools in the repo or a scratch directory, for example `bun add -d @ast-grep/cli ts-morph`.

## 1. Define done

Done means that the only `oldLog` calls left are the logged skips, no file still imports `oldLog` without using it, and the typecheck passes.

## 2. Inventory

Find every call by shape and count the calls per file. Without `-l`, ast-grep picks the language from each file's extension:

```bash
SCRATCH=$(mktemp -d)
ast-grep run -p 'oldLog($$$ARGS)' --json=stream src > "$SCRATCH/sites.jsonl"
jq -r '.file' "$SCRATCH/sites.jsonl" | sort | uniq -c
```

Each JSON line has `file`, `language`, `range.start.line`, and `metaVariables`. Turn the lines into a TSV with `jq` when the gate or a brief needs one. `range.start.line` is 0-based, so the command adds 1:

```bash
jq -r '[.file, (.range.start.line + 1), .text] | @tsv' "$SCRATCH/sites.jsonl" > "$SCRATCH/sites.tsv"
```

Also search for aliased imports and namespace calls, which the pattern above misses:

```bash
rg -n 'oldLog as |\.oldLog\(' src
```

## 3. Bucket

Two shapes appear. `oldLog("value", x);` is a statement and always takes the same rewrite. `const r = oldLog("other");` uses the return value, so it goes to the skip log.

## 4. Codemod

Write one rewrite rule and one skip rule per language in one file. The skip rules have no `fix`, so they only report:

```yaml
# old-log.yml
id: old-log-ts
language: ts
rule:
  pattern: oldLog($$$ARGS)
  inside:
    kind: expression_statement
fix: logger.info($$$ARGS)
---
id: old-log-skip-ts
language: ts
rule:
  pattern: oldLog($$$ARGS)
  not:
    inside:
      kind: expression_statement
---
id: old-log-tsx
language: tsx
rule:
  pattern: oldLog($$$ARGS)
  inside:
    kind: expression_statement
fix: logger.info($$$ARGS)
---
id: old-log-skip-tsx
language: tsx
rule:
  pattern: oldLog($$$ARGS)
  not:
    inside:
      kind: expression_statement
```

Preview, apply, write the skip log, and confirm that only the skips are left:

```bash
git status --porcelain                         # must print nothing
ast-grep scan -r old-log.yml src               # prints a diff, writes nothing
ast-grep scan -r old-log.yml -U src            # applies every fix
ast-grep scan -r old-log.yml --json=stream src \
  | jq -r 'select(.ruleId | startswith("old-log-skip")) | [.file, (.range.start.line + 1), "value-used"] | @tsv' \
  > "$SCRATCH/skips.tsv"
ast-grep run -p 'oldLog($$$A)' --json=stream src | jq -s 'length'   # must equal: wc -l < "$SCRATCH/skips.tsv"
```

For a one-off rewrite without a rule file, `ast-grep run -p 'oldLog($$$A)' -r 'logger.info($$$A)' src` previews the change and `-U` applies it.

If the repo already uses jscodeshift, the same rewrite is a transform. Run one pass per parser with `--fail-on-error`, because jscodeshift otherwise exits 0 when a file fails to parse, and the tsx parser rejects `<T>x` casts in `.ts` files:

```ts
// old-log.transform.ts
import type { API, FileInfo } from "jscodeshift";

export default function transform(file: FileInfo, api: API) {
  const j = api.jscodeshift;
  return j(file.source)
    .find(j.ExpressionStatement, { expression: { type: "CallExpression", callee: { name: "oldLog" } } })
    .forEach((path) => {
      const call = path.node.expression;
      if (call.type === "CallExpression") {
        call.callee = j.memberExpression(j.identifier("logger"), j.identifier("info"));
      }
    })
    .toSource();
}
```

```bash
jscodeshift -t old-log.transform.ts --parser=ts --extensions=ts --fail-on-error --dry --print src
jscodeshift -t old-log.transform.ts --parser=tsx --extensions=tsx --fail-on-error --dry --print src
```

### Follow-up codemod for imports

The rewrite can leave `import { oldLog } from "./log"` unused. Removing an import safely needs references, so this step uses ts-morph instead of a pattern. The script prints one TSV line per change and writes nothing with `--dry`:

```ts
// remove-unused-old-log.ts
import { Project } from "ts-morph";

const dryRun = process.argv.includes("--dry");
const project = new Project({ skipAddingFilesFromTsConfig: true });
project.addSourceFilesAtPaths(["src/**/*.ts", "src/**/*.tsx"]);

for (const file of project.getSourceFiles()) {
  for (const decl of file.getImportDeclarations()) {
    for (const named of decl.getNamedImports()) {
      if (named.getName() !== "oldLog") continue;
      const name = named.getNameNode();
      const uses = name
        .findReferencesAsNodes()
        .filter((node) => node.getSourceFile() === file && node !== name);
      if (uses.length > 0) continue;
      console.log(`${file.getFilePath()}\tremove-import\t${named.getName()}`);
      named.remove();
    }
    if (decl.getNamedImports().length === 0 && !decl.getDefaultImport() && !decl.getNamespaceImport()) {
      decl.remove();
    }
  }
}
if (!dryRun) await project.save();
```

```bash
bun remove-unused-old-log.ts --dry    # lists what it would remove
bun remove-unused-old-log.ts          # applies
bun remove-unused-old-log.ts | wc -l  # a rerun prints 0 lines
```

Adding the `logger` import works the same way, with `file.addImportDeclaration(...)` in every file that now calls `logger.info` without importing it.

## 5. Gate

Fill `check_item` in the [gate template](gate.template.sh) so each item is one file, and set the template's tool line to `GATE_TOOLS="ast-grep jq awk"`. The check reports a missing file as an error, so a typo in the item list cannot pass. It counts only calls that are not in the skip log:

```bash
check_item() {
  local item="$1" tsv="$2" left skipped
  [ -f "$item" ] || { printf 'ERROR\tmissing\t%s\tfile not found\n' "$item" >>"$tsv"; return; }
  left=$(ast-grep run -p 'oldLog($$$A)' --json=stream "$item" | jq -s 'length')
  skipped=$(awk -F'\t' -v f="$item" '$1 == f' "$SKIPS" | wc -l)
  [ "$left" -le "$skipped" ] || printf 'ERROR\tleft\t%s\t%s oldLog calls left, %s skipped\n' "$item" "$left" "$skipped" >>"$tsv"
}
```

Run it with the skip log exported, then run the typecheck once over the whole project:

```bash
SKIPS="$SCRATCH/skips.tsv" OUT_DIR=$(mktemp -d) bash gate.sh src/a.ts src/b.tsx
```

## 6. Residue

The skip log is the residue. Each line names a call whose return value is used. Give those lines to a model through the [loop brief](loop-brief.template.md), with one fix-table row per gate check.

## 7. Accept

Rerun the gate over every file in the inventory and read the counts. Then read a sample of the residue diffs.

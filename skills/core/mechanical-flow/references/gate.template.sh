#!/usr/bin/env bash
# Gate template. Usage: OUT_DIR="$(mktemp -d)" gate.sh <item> [<item>...]
# Writes "$OUT_DIR/<item>.tsv" (LEVEL<TAB>check<TAB>where<TAB>message; "/" and other odd characters in <item> become "__")
# and prints one tab-separated line per item: <item><TAB>errors=<n><TAB>warns=<n><TAB><tsv path>.
# Exit 1 if any item has an ERROR (or its check crashed), 2 on bad usage or a missing tool.
# Fill GATE_TOOLS and check_item; keep the rest.
set -uo pipefail

: "${OUT_DIR:?set OUT_DIR to a per-agent mktemp -d scratch dir}"
[ $# -gt 0 ] || { echo "usage: OUT_DIR=<dir> gate.sh <item>..." >&2; exit 2; }
mkdir -p "$OUT_DIR" || exit 2

# Every command check_item runs. A check that cannot run must fail the gate, never count 0.
GATE_TOOLS="grep"
for tool in $GATE_TOOLS; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done

# check_item <item> <tsv>: append findings to <tsv>. Report a missing input as an ERROR,
# because a count pipeline over a missing file prints 0 and reads as a pass. Example line:
#   printf 'ERROR\tcite\t%s:%s\t%s\n' "$file" "$line" "cited line missing" >>"$2"
check_item() {
  local item="$1" tsv="$2"
  # TODO: replace this stub with real checks (tsc, rg, AST script). It fails every item until you do.
  printf 'ERROR\ttodo\t%s\tcheck_item not implemented\n' "$item" >>"$tsv"
}

rc=0
for item in "$@"; do
  tsv="$OUT_DIR/${item//[^A-Za-z0-9._-]/__}.tsv"
  : >"$tsv" || { echo "cannot write $tsv" >&2; exit 2; }
  check_item "$item" "$tsv" || printf 'ERROR\tgate\t%s\tcheck_item exited non-zero\n' "$item" >>"$tsv"
  # grep -c: exit 1 means no match (count 0); anything above 1 means the file could not be read, which fails the gate.
  errors=$(grep -c '^ERROR' "$tsv"); [ $? -le 1 ] || errors=1
  warns=$(grep -c '^WARN' "$tsv"); [ $? -le 1 ] || warns=0
  printf '%s\terrors=%s\twarns=%s\t%s\n' "$item" "$errors" "$warns" "$tsv"
  [ "$errors" -gt 0 ] && rc=1
done
exit $rc

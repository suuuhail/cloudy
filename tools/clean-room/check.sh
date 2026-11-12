#!/usr/bin/env bash
# Clean-room identifier check (see docs/adr/0001-independent-clean-room-rebuild.md).
# Fails when a distinctive identifier from the reference codebase appears outside docs/.
# Usage: tools/clean-room/check.sh [root-dir]   (default: the repository root)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${1:-$here/../..}" && pwd)"
denylist="$here/denylist.txt"

patterns="$(mktemp)"
trap 'rm -f "$patterns"' EXIT
# Drop comments and blank lines; strip CR in case the file was saved with CRLF.
sed -e 's/\r$//' "$denylist" | grep -vE '^[[:space:]]*(#|$)' > "$patterns"

matches="$(
  find "$root" \
    \( -path "$root/.git" -o -path "$root/.claude" -o -path "$root/docs" -o -path "$here" \
       -o -name node_modules -o -name dist -o -name build -o -name coverage \
       -o -name .data -o -path "$root/upload" \) -prune \
    -o -type f ! -name CLAUDE.md -print0 \
  | xargs -0 -r grep -nHIE -f "$patterns" -- \
  | grep -v 'clean-room-allow' \
  || true
)"

if [ -n "$matches" ]; then
  echo "clean-room check FAILED: reference identifiers found (use our own names, or mark a justified line with clean-room-allow):" >&2
  echo "$matches" >&2
  exit 1
fi

echo "clean-room check passed ($(wc -l < "$patterns" | tr -d ' ') patterns)"

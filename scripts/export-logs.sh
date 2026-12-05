#!/usr/bin/env bash
# Copies this project's Claude Code session logs into ./logs and redacts common secrets.
set -euo pipefail
proj="$(pwd)"
key="$(echo "$proj" | sed 's#[/.]#-#g')"
src="$HOME/.claude/projects/$key"
if [ ! -d "$src" ]; then
  # Fallback: match on folder name
  src="$(find "$HOME/.claude/projects" -maxdepth 1 -type d -name "*$(basename "$proj")*" | head -1 || true)"
fi
if [ -z "${src:-}" ] || [ ! -d "$src" ]; then
  echo "No Claude Code logs found for $proj under ~/.claude/projects" >&2
  exit 1
fi
mkdir -p logs
for f in "$src"/*.jsonl; do
  [ -e "$f" ] || continue
  sed -E \
    -e 's/sk-ant-[A-Za-z0-9_-]+/[REDACTED]/g' \
    -e 's/sk-[A-Za-z0-9_-]{20,}/[REDACTED]/g' \
    -e 's/gh[pousr]_[A-Za-z0-9]{20,}/[REDACTED]/g' \
    -e 's/AKIA[0-9A-Z]{16}/[REDACTED]/g' \
    "$f" |
  # Personal data: real email addresses (test and example domains stay, JSON escapes kept intact),
  # a profile "Location:" line, and any extra word given in PII_LOC (never stored in this file).
  perl -pe '
    BEGIN { $loc = $ENV{PII_LOC} // ""; }
    s{(?:(?<![\w.+\\-])|(?<=\\[nrt"]))[\w+-]+(?:\\*\.[\w+-]+)*\@(?!(?:[\w-]+\\*\.)*(?:test|example\\*\.(?:com|org)|anthropic\\*\.com)\b)[\w-]+(?:\\*\.[\w-]+)+}{[REDACTED_EMAIL]}g;
    s/(\*\*Location:\*\*)[^\\"]*/$1 [REDACTED]/g;
    s/\Q$loc\E/[REDACTED]/g if length $loc;
  ' > "logs/$(basename "$f")"
done
echo "Exported $(ls logs/*.jsonl 2>/dev/null | wc -l | tr -d ' ') session log(s) to ./logs from $src"

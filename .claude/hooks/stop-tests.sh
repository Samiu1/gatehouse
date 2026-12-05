#!/usr/bin/env bash
# Stop hook: blocks the agent from ending its turn while tests fail.
# Escape hatch: touch .claude/SKIP_STOP_HOOK to turn it off.
input="$(cat)"
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

# Avoid loops: if we already blocked once this turn, let it stop.
if echo "$input" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true'; then
  exit 0
fi
[ -f .claude/SKIP_STOP_HOOK ] && exit 0

if [ -f package.json ] && grep -q '"test"' package.json; then
  out="$(npm test --silent 2>&1)"; code=$?
elif [ -f pyproject.toml ] || [ -f pytest.ini ]; then
  out="$(python -m pytest -q 2>&1)"; code=$?
else
  exit 0
fi

if [ $code -ne 0 ]; then
  echo "Tests are failing. Fix them (or explain why they are expected to fail right now) before stopping." >&2
  echo "$out" | tail -40 >&2
  exit 2
fi
exit 0

#!/bin/sh
# Claude Code PreToolUse hook for Bash. wait-loop-claude.awk denies a command that
# loops around `sleep` and says what to do instead. Anything else gets no output
# and takes the normal permission flow. Every path exits 0.
out=$(LC_ALL=C awk -f "${CLAUDE_PLUGIN_ROOT}/hooks/json.awk" \
  -f "${CLAUDE_PLUGIN_ROOT}/hooks/wait-loop.awk" \
  -f "${CLAUDE_PLUGIN_ROOT}/hooks/wait-loop-claude.awk") || out=
[ -z "$out" ] || printf '%s\n' "$out"
exit 0

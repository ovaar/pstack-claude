# Decides one Claude Code PreToolUse call for Bash. Run after json.awk and
# wait-loop.awk, with the payload on stdin. Prints one deny object, or nothing.
BEGIN {
  if (!jparse() || JBAD) exit 0
  if (jget("/tool_name") != "Bash") exit 0
  if (wait_loop(jget("/tool_input/command")))
    print "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"" esc(WAIT_LOOP_REASON) "\"}}"
}

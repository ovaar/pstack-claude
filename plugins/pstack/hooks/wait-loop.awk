# Shared by the Claude Code and GitHub Copilot PreToolUse hooks. Run after
# json.awk. wait_loop(cmd) is true when a shell command loops around `sleep`
# with while or until, which is how an agent polls for a background command.
# Prints no decision itself; WAIT_LOOP_REASON holds the deny text.
#
# Two such loops that wait with `pgrep -f <pattern>` keep each other alive,
# because each loop's own shell command line matches the other's pattern
# (macOS pgrep skips only its ancestors), so neither exits.
#
# Keywords count only at a command position (line start, or after ; & | ( {),
# so prose in a commit message or an echo does not trip the rule. A for loop,
# and a lone `sleep 2`, are not loops around a wait and pass.
function wait_loop(cmd,    head, tail, at) {
  WAIT_LOOP_REASON = "pstack wait-loop check: a while or until loop around `sleep` waits by polling, and two such loops that match each other's `pgrep -f` pattern never exit. Run the long command itself with run_in_background and end the turn, because the runtime notifies you when it exits. To watch a process or a file, use the Monitor tool with a `for` loop that ends by itself, for example `for i in $(seq 60); do [ -f done.flag ] && break; sleep 5; done`. A single `sleep` and a `for` loop are allowed."
  at = match(cmd, /(^|[;&|({\n])[ \t]*(while|until)[ \t\n(!\[]/)
  if (!at) return 0
  tail = substr(cmd, at + RLENGTH)
  return match(tail, /(^|[;&|({\n]|[ \t;]do)[ \t]*sleep([ \t]|$)/) > 0
}

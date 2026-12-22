# Shared by the Claude Code and GitHub Copilot PreToolUse hooks. Run after
# json.awk. wait_loop(cmd) is true when a shell command loops around `sleep`
# with while or until and nothing bounds the loop, which is how an agent polls
# for a background command. Prints no decision itself; WAIT_LOOP_REASON holds
# the deny text.
#
# Two such loops that wait with `pgrep -f <pattern>` keep each other alive,
# because each loop's own shell command line matches the other's pattern
# (macOS pgrep skips only its ancestors), so neither exits. A loop with an
# attempt cap or a deadline exits on its own, so it passes. That is the loop the
# Monitor tool takes. Claude Code hands a Monitor call to this hook as a Bash
# call, so the check cannot tell the two apart and judges the loop itself.
#
# Keywords count only at a command position (line start, or after ; & | ( {),
# so prose in a commit message or an echo does not trip the rule. A for loop,
# and a lone `sleep 2`, are not loops around a wait and pass.
function wait_loop(cmd,    tail, at, body) {
  WAIT_LOOP_REASON = "pstack wait-loop check: an unbounded while or until loop around `sleep` waits by polling, and two such loops that match each other's `pgrep -f` pattern never exit. Run the long command itself with run_in_background and end the turn, because the runtime notifies you when it exits. To watch a process or a file, use the Monitor tool with a loop that has an attempt cap, for example `n=0; until [ -f done.flag ] || [ $n -ge 60 ]; do n=$((n+1)); sleep 5; done`. A single `sleep`, a `for` loop without a wait and a loop with an attempt cap or deadline are allowed."
  at = match(cmd, /(^|[;&|({\n])[ \t]*(while|until)[ \t\n(!\[]/)
  if (!at) return 0
  tail = substr(cmd, at + RLENGTH)
  if (!match(tail, /(^|[;&|({\n]|[ \t;]do)[ \t]*sleep([ \t]|$)/)) return 0
  body = tail
  if (match(tail, /(^|[ \t;\n])done([ \t;\n]|$)/)) body = substr(tail, 1, RSTART)
  return !loop_bounded(body)
}

# A loop is bounded when it compares a counter or the clock with a cap and also
# moves that counter or reads that clock. A cap that nothing counts never trips.
function loop_bounded(body,    cap, step) {
  cap = match(body, /-(ge|gt|lt|le)[ \t]+["$0-9]/) || match(body, /\(\([^)]*[<>]/)
  step = match(body, /\+\+|\+=|[+][ \t]*1|SECONDS/)
  return cap && step
}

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
#
# The body of a heredoc that `cat` or `tee` writes to a file is a file's text,
# not a loop this command runs, so it is not matched. It is matched when the rest
# of the command could run it as shell.
function wait_loop(cmd,    head, tail, at) {
  WAIT_LOOP_REASON = "pstack wait-loop check: a while or until loop around `sleep` waits by polling, and two such loops that match each other's `pgrep -f` pattern never exit. Run the long command itself with run_in_background and end the turn, because the runtime notifies you when it exits. To watch a process or a file, use the Monitor tool with a `for` loop that ends by itself, for example `for i in $(seq 60); do [ -f done.flag ] && break; sleep 5; done`. A single `sleep` and a `for` loop are allowed."
  cmd = without_written_heredocs(cmd)
  at = match(cmd, /(^|[;&|({\n])[ \t]*(while|until)[ \t\n(!\[]/)
  if (!at) return 0
  tail = substr(cmd, at + RLENGTH)
  return match(tail, /(^|[;&|({\n]|[ \t;]do)[ \t]*sleep([ \t]|$)/) > 0
}

# cmd without the bodies of heredocs that are only written to a file. Returns cmd
# whole when anything outside those bodies can run a file as shell: a shell, `.`,
# `source`, `eval`, `chmod`, or a written file named as the command.
function without_written_heredocs(cmd,    n, L, i, j, end, rest, names, count, T, body) {
  n = split(cmd, L, "\n")
  for (i = 1; i <= n; i++) {
    rest = rest L[i] "\n"
    if (!heredoc_write(L[i])) continue
    body = ""
    for (j = i + 1; j <= n; j++) {
      end = L[j]
      if (HD_DASH) sub(/^\t+/, "", end)
      if (end == HD_DELIM) break
      body = body L[j] "\n"
    }
    # An unquoted delimiter lets the shell run substitutions in the body.
    if (j > n || (!HD_QUOTED && body ~ /`|\$\(/)) continue
    names = names HD_NAMES
    i = j
  }
  if (rest ~ /(^|[ \t\n;&|({\/"'])(bash|sh|zsh|dash|ksh|source|eval|chmod)([ \t\n;&|)}<>"']|$)/) return cmd
  if (rest ~ /(^|[;&|({\n])[ \t]*\.[ \t]/) return cmd
  count = split(names, T, "\n")
  for (i = 1; i < count; i++) {
    gsub(/[^A-Za-z0-9_\/-]/, "[&]", T[i])
    if (rest ~ ("(^|[;&|({\n])[ \t]*((nohup|exec|time|sudo|env|nice|timeout[ \t]+[^ \t]+)[ \t]+)*[\"']?([^ \t\n;&|\"']*\\/)" T[i] "([\"' \t\n;&|)]|$)")) return cmd
  }
  return rest
}

# True when line opens one heredoc in a `cat` or `tee` command that writes it to
# a file, with no pipe. Sets HD_DELIM, HD_DASH, HD_QUOTED, and HD_NAMES, the
# written files' base names, one per line.
function heredoc_write(line,    op, part, n, i, s, word, tee, to_file, name) {
  if (line ~ /\|/ || !match(line, /<<-?[ \t]*[\\"']?[A-Za-z_][A-Za-z0-9_]*["']?/)) return 0
  op = substr(line, RSTART, RLENGTH)
  if (index(substr(line, RSTART + RLENGTH), "<<")) return 0
  HD_DASH = op ~ /^<<-/
  HD_QUOTED = op ~ /[\\"']/
  HD_DELIM = op
  gsub(/^<<-?[ \t]*|[\\"']/, "", HD_DELIM)
  n = split(line, part, /&&|;/)
  for (i = 1; i <= n; i++) if (index(part[i], op)) break
  s = part[i]
  if (!match(s, /^[ \t]*(cat|tee)([ \t<>]|$)/)) return 0
  tee = s ~ /^[ \t]*tee/
  sub(/^[ \t]*(cat|tee)/, "", s)
  word = "^(\"[^\"`(]*\"|'[^']*'|[^ \t\"'<>|&;()`])+"
  HD_NAMES = ""
  while (1) {
    sub(/^[ \t]+/, "", s)
    if (s == "") return HD_NAMES != ""
    if (index(s, op) == 1) { s = substr(s, length(op) + 1); continue }
    to_file = match(s, /^[0-9]*>>?[ \t]*/)
    if (to_file) s = substr(s, RLENGTH + 1)
    if (!match(s, word)) return 0
    name = substr(s, 1, RLENGTH)
    s = substr(s, RLENGTH + 1)
    if (!to_file && !(tee && name !~ /^-/)) continue
    gsub(/["']/, "", name)
    if (name ~ /^\/dev\//) continue
    sub(/.*\//, "", name)
    HD_NAMES = HD_NAMES name "\n"
  }
}

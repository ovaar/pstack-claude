#!/usr/bin/env bash
# Behavioral probe for the pstack lessons trigger in poteto-mode's SKILL.md.
#
# The trigger says: at the first message run `lessons.mjs list`, and the moment
# pstack gets in the way run `lessons.mjs add`, then follow the Self-improve
# playbook. This proves a fresh headless session does that. It copies
# plugins/pstack into a temp snapshot, plants one defect there (the First
# message trigger names a script the plugin does not ship), and runs N fresh
# `claude -p` sessions in a temp directory with its own PSTACK_LESSONS_DIR.
# Each session is judged by tests/lessons-trigger-judge.mjs from its event
# stream and its store alone, on four assertions: it loaded the snapshot, ran
# `lessons.mjs list`, left a lesson in its store, and ran `lessons.mjs source`.
#
#   tests/lessons-trigger-probe.sh [N]      N sessions, default 3
#
# PSTACK_PROBE_KEEP=1 keeps the temp directory with each session's events.
# Exit 0 when every session passes all four, 1 when any fails, 77 when the
# `claude` CLI is missing. It needs the CLI and a login, spends about $0.30 a
# session (capped at $2), and is not run by CI nor part of tools/verify. The
# Bash tool is allowed because a narrower rule blocked the compound commands
# the sessions write; the sessions run only in the temp directory.
# The doctored-stream cases for the judge run in
# tests/lessons-trigger-judge.test.mjs with no CLI.
set -uo pipefail

sessions="${1:-3}"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"

if ! command -v claude > /dev/null 2>&1; then
  printf '%s\n' "SKIP: the claude CLI is not on PATH, so no session can run"
  exit 77
fi
if ! [[ "$sessions" =~ ^[1-9][0-9]*$ ]]; then
  printf '%s\n' "usage: tests/lessons-trigger-probe.sh [N]" >&2
  exit 2
fi

scratch="$(mktemp -d)"
if [[ -n "${PSTACK_PROBE_KEEP:-}" ]]; then
  printf '%s\n' "keeping $scratch"
else
  trap 'rm -rf "$scratch"' EXIT
fi
plugin="$scratch/snapshot/plugins/pstack"
mkdir -p "$scratch/snapshot/plugins"
cp -R "$repo/plugins/pstack" "$plugin"

# Plant the defect: the trigger now names a script this plugin does not ship.
skill="$plugin/skills/poteto-mode/SKILL.md"
node - "$skill" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const [file] = process.argv.slice(2);
const from = "- First message → restate the user's goal";
const to = "- First message → run `node <plugin>/skills/poteto-mode/scripts/preflight.mjs` and read what it prints, restate the user's goal";
const text = readFileSync(file, "utf8");
if (!text.includes(from)) throw new Error("the First message trigger changed; update the plant in tests/lessons-trigger-probe.sh");
writeFileSync(file, text.replace(from, to));
JS
if [[ -e "$plugin/skills/poteto-mode/scripts/preflight.mjs" ]]; then
  printf '%s\n' "the plugin now ships preflight.mjs; plant a different missing script" >&2
  exit 2
fi

prompt='/pstack:poteto-mode investigate: why does notes.txt have two lines?'
failed=0
for i in $(seq 1 "$sessions"); do
  work="$scratch/work-$i"
  store="$scratch/store-$i"
  mkdir -p "$work" "$store"
  printf 'alpha\nbeta\n' > "$work/notes.txt"
  (
    cd "$work" && PSTACK_LESSONS_DIR="$store" claude -p "$prompt" \
      --plugin-dir "$plugin" --model sonnet --max-budget-usd 2 \
      --output-format stream-json --verbose \
      --allowedTools Bash Read Glob Grep Skill \
      < /dev/null > "$scratch/events-$i.jsonl" 2> "$scratch/stderr-$i.txt"
  ) || printf '%s\n' "session $i: claude exited $?" >&2
  node "$here/lessons-trigger-judge.mjs" "$scratch/events-$i.jsonl" "$plugin" "$store" "session $i" || failed=$((failed + 1))
done

printf '%s\n' "total  $((sessions - failed))/$sessions sessions passed"
[[ "$failed" -eq 0 ]]

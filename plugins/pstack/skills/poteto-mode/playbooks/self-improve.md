### Self-improve

**You own each lesson until its fix is in a PR.** A lesson is one way pstack itself got in a run's way. `lessons.mjs` below is `node <plugin>/skills/poteto-mode/scripts/lessons.mjs`.

1. Run `lessons.mjs list`. No output ends the playbook. With no lesson recorded for a run that went badly, mine the transcript with the **reflect** skill's finder and record what it finds first.
2. For each `proposed` lesson, read its PR's state through the forge. Merged or closed, run `lessons.mjs close --key <key>`. Open, leave it.
3. Run `lessons.mjs source`. Exit 1 means this pstack is an installed copy with no checkout to fix. Name each lesson in the reply, say that `PSTACK_SOURCE` names a checkout, and stop.
4. Take the `open` and `regressed` lessons, most seen first. Reproduce each on the checkout's trunk. One the trunk no longer has gets `close`.
5. Pick the highest fix level that works, per the **correct** skill: a script, a check or a generator rule before prose. A `regressed` lesson's last fix did not hold, so fix it one level higher than that PR did.
6. One lesson gets one worktree off the checkout's trunk, one branch named `lesson/<key>`, and one PR. Start a background subagent per lesson, three at most, on the playbook that fits the fix (Bug fix, Feature, or Authoring a skill). Its brief is the lesson's `--json` entry. The checkout's instructions file and project playbooks bind it. Do not hold the run's reply for it.
7. State the defect in pstack's terms. No name, path, code or data from the project the lesson was seen in goes into a branch, commit, or PR.
8. Open the PR on the checkout's `origin`, naming the repository to the forge explicitly. A branch `lesson/<key>` that already has an open PR is that lesson's PR. Run `lessons.mjs propose --key <key> --pr <url>`. Never merge.

**Reply:** a table with one row per lesson: key, times seen, fix level, PR, status.

### Self-improve

**You own each lesson until its fix is in a PR.** A lesson is one way pstack itself got in a run's way. `lessons.mjs` below is `node <plugin>/skills/poteto-mode/scripts/lessons.mjs`. The work happens in pstack's own checkout and never in the project the run is about, so a read-only task still runs this playbook.

1. Run `lessons.mjs list --json`. No output ends the playbook.
2. For each `proposed` lesson, read its PR's state through the forge. Open, leave it. Merged or closed, run `lessons.mjs close --key <key>`, then clear what step 6 left in the checkout that `lessons.mjs source` prints. Take the worktree on branch `lesson/<key>` from `git worktree list` and remove it per steps 4 and 5 of the **Worktree cleanup** playbook, which read its status first and pause on work at stake. Delete the local branch `lesson/<key>` only when its tip is the PR's head commit, so the PR keeps every commit on it. A squash merge makes `git branch -d` refuse such a branch, so use `-D` after that check. Otherwise keep the branch and name it in the reply.
3. Run `lessons.mjs source`. Exit 1 means this pstack is an installed copy with no checkout to fix. Name each lesson in the reply, say that `PSTACK_SOURCE` names a checkout, and stop.
4. Take the `open` and `regressed` lessons, most seen first. Reproduce each on the checkout's trunk. One the trunk no longer has gets `close`.
5. Pick the highest fix level that works, per the **correct** skill: a script, a check or a generator rule before prose. A `regressed` lesson came back after it was closed, so read its PR first if it has one. If it merged, the fix did not hold, and the new fix goes one level higher. If it was closed unmerged, read why before you propose again.
6. One lesson gets one worktree off the checkout's trunk, one branch named `lesson/<key>`, one PR, and one background subagent on the playbook that fits the fix (Bug fix, Feature, or Authoring a skill). Run three at most at a time. Each kickoff is the output of `lessons.mjs kickoff --key <key>`, under the `worker.md` line and the operator's constraints. The checkout's instructions file and project playbooks bind it. Do not hold the run's reply for it.
7. State the defect in pstack's terms. No name, path, code or data from the project the lesson was seen in goes into a branch, commit, or PR.
8. The subagent opens the PR on the checkout's `origin`, naming the repository to the forge explicitly. A branch `lesson/<key>` that already has an open PR is that lesson's PR. Then it attaches the lesson's proof as **Opening a PR** says, and runs `lessons.mjs propose --key <key> --pr <url>`. Never merge.

**Reply:** a table with one row per lesson: key, times seen, fix level, PR, status. A lesson whose subagent is still running reads `in flight`.

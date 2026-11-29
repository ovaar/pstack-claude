### Opening a PR

Invoked at the end of every other playbook.

Work from a git worktree off trunk, and keep unrelated work out of it. Rebase into small, landable commits. Run `/deslop` over the diff before commit. Before you commit, merge, or deploy from a worktree, list the live agents and stop every one that holds it, including grandchildren you never launched. Confirm each stop, then run `git status` and read the tree you are about to ship.

Title: `type(scope): subject`, naming a real symbol when one carries the change. Body: a one-minute briefing under 40 lines with these `##` headings in order, dropping empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask about), `## Blast Radius`, `## Verification`. When the repository has its own pull request template, such as `.github/pull_request_template.md`, fill that template's headings in its order instead, and put this content under them.

Stack follow-ups by base branch. Open PRs ready, through the run's PR tool with `draft: false`. Without one, use `gh pr create --repo <owner/repo>` without `--draft`, or `origin pr create --status open` when Origin's CLI resolves the repository. Name the repository your kickoff gives, else the one the branch was pushed to, because in a fork clone a bare `gh pr create` can open the PR on the parent. Opening a PR does not start a babysit.

# Project playbooks

A repository can add playbooks of its own under `.agents/playbooks/`, one Markdown file each. Playbooks under `~/.agents/playbooks/` take the same form and apply in every repository; when playbooks from both folders fit, apply the home folder's changes first.

Each file's frontmatter names `extends`, the bundled playbook stems it builds on (comma-separated, or empty for a standalone playbook), and `when`, one sentence naming the requests it serves.

When the playbook you match is one a project playbook extends, or the task fits a project playbook's `when`, open that file as well. Copy the bundled steps into the todolist verbatim, then apply each change at the step its quoted text names, and stop where the project playbook says to stop. `todo.mjs` does the copying and the placing.

A change is a list item that starts with `**After**`, `**Before**`, `**Replace**` or `**In**` followed by a quoted run of the bundled step's own words. In a playbook with no numbered steps, each paragraph and each list item is a step.

Before you apply a project playbook, run `node <plugin>/skills/poteto-mode/scripts/check-playbooks.mjs` from the repository root. It checks both folders and fails when a project playbook extends a playbook this version lacks, or quotes step text this version no longer has, which happens when a pstack upgrade rewrites a step. Report each line it prints to the user and do not guess where an unanchored change belongs.

# Recording a pstack lesson

A lesson is one way pstack itself got in a run's way. Record it the moment you meet it, before your next step.

Reuse a key that `lessons.mjs list` prints when the defect is the same. For example, when a playbook step names a skill this session does not list, run this command, then carry on:

```shell
node <plugin>/skills/poteto-mode/scripts/lessons.mjs add \
  --key <playbook>-names-absent-skill \
  --target skills/poteto-mode/playbooks/<playbook>.md \
  --summary "<what is wrong>" \
  --evidence "<what you saw>" \
  --proposal "<the fix>"
```

Write the key and all three texts in pstack's terms, with no name, path or data from the project you are working in.

On Claude Code, the session start prints the open lessons, and a stop hook holds back a reply from a session that recorded a lesson without starting its fix. A subagent that meets a defect records it and reports it, and does not start the **Self-improve** playbook.

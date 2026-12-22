// The shipped PreToolUse hooks that deny a Bash command looping around `sleep`,
// run for real: Claude Code's hooks/hooks.json entry and the GitHub Copilot
// entry in hooks/copilot-hooks.json.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = fileURLToPath(new URL("../plugins/pstack/", import.meta.url));
const hooks = (file) => JSON.parse(readFileSync(join(pluginRoot, "hooks", file), "utf8")).hooks.PreToolUse;
const claudeEntry = hooks("hooks.json");
const copilotEntry = hooks("copilot-hooks.json");

const evidenceLoop = 'while pgrep -f "x --cov" >/dev/null; do sleep 5; done; tail log';

function run(entry, env, payload) {
  const r = spawnSync("sh", ["-c", entry[0].hooks[0].command], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const claude = (command, tool = "Bash") =>
  run(claudeEntry, { CLAUDE_PLUGIN_ROOT: pluginRoot }, { hook_event_name: "PreToolUse", cwd: "/work", tool_name: tool, tool_input: { command } });
const copilot = (command) =>
  run(copilotEntry, { COPILOT_PLUGIN_ROOT: pluginRoot }, { hook_event_name: "PreToolUse", cwd: "/work", tool_name: "Bash", tool_input: { command } });

const deniedClaude = (r) => {
  expect(r.status).toBe(0);
  expect(r.err).toBe("");
  const o = JSON.parse(r.out).hookSpecificOutput;
  expect(o.hookEventName).toBe("PreToolUse");
  expect(o.permissionDecision).toBe("deny");
  return o.permissionDecisionReason;
};

describe("Claude Code wait-loop hook", () => {
  test("is wired to Bash only", () => {
    expect(claudeEntry).toHaveLength(1);
    expect(claudeEntry[0].matcher).toBe("Bash");
  });

  test("denies the pgrep wait loop and names the fix", () => {
    const reason = deniedClaude(claude(evidenceLoop));
    expect(reason).toContain("run_in_background");
    expect(reason).toContain("Monitor");
  });

  test.each([
    ["until with a newline do", "until [ -f done.flag ]\ndo\n  sleep 1\ndone"],
    ["while true", "while true; do curl -s localhost:3000 && break; sleep 2; done"],
    ["after another command", "make test && until ! pgrep runner; do sleep 3; done"],
    ["inside braces", "{ while kill -0 123; do sleep 1; done; }"],
  ])("denies %s", (_, cmd) => deniedClaude(claude(cmd)));

  test.each([
    ["a for loop without a wait", "for f in *; do echo $f; done"],
    ["a lone sleep", "sleep 2"],
    ["a while loop without sleep", "while read l; do echo $l; done < file"],
    ["a commit message that mentions both words", 'git commit -m "fix while loop with sleep"'],
    ["a bounded for loop with sleep", "for i in 1 2 3; do curl -s localhost && break; sleep 1; done"],
  ])("allows %s", (_, cmd) => expect(claude(cmd)).toEqual({ status: 0, out: "", err: "" }));

  // Claude Code hands a Monitor call to this hook as a Bash call (tool_name "Bash"
  // with the same command), so the check cannot tell the two apart and judges the
  // loop itself: an attempt cap makes the loop exit, so it is allowed.
  test.each([
    ["an until loop with an attempt counter", "n=0; until [ -f done.flag ] || [ $n -ge 60 ]; do n=$((n+1)); sleep 5; done"],
    ["a while loop with a counter bound", 'i=0; while pgrep -f "x --cov" >/dev/null && [ "$i" -lt 120 ]; do i=$((i+1)); sleep 5; done'],
    ["an until loop with a $SECONDS deadline", "until [ -f done.flag ] || [ $SECONDS -ge 300 ]; do sleep 2; done"],
    ["an arithmetic cap", "n=0; while ! [ -f done.flag ] && (( n++ < 60 )); do sleep 5; done"],
  ])("allows %s", (_, cmd) => expect(claude(cmd)).toEqual({ status: 0, out: "", err: "" }));

  test.each([
    ["a cap that is never counted", "n=0; until [ -f done.flag ] || [ $n -ge 60 ]; do sleep 5; done"],
    ["a counter with no cap", "n=0; until [ -f done.flag ]; do n=$((n+1)); sleep 5; done"],
  ])("still denies %s", (_, cmd) => deniedClaude(claude(cmd)));

  test("the refusal's own example loop is allowed", () => {
    const reason = deniedClaude(claude(evidenceLoop));
    const example = /for example `([^`]+)`/.exec(reason)?.[1];
    expect(example).toBeDefined();
    expect(claude(example)).toEqual({ status: 0, out: "", err: "" });
    expect(copilot(example)).toEqual({ status: 0, out: "", err: "" });
  });

  test("never decides on a tool other than Bash", () => {
    expect(claude(evidenceLoop, "Monitor")).toEqual({ status: 0, out: "", err: "" });
  });

  test("stays silent on input it cannot parse", () => {
    const r = spawnSync("sh", ["-c", claudeEntry[0].hooks[0].command], {
      input: "not json",
      env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: pluginRoot },
      encoding: "utf8",
    });
    expect({ status: r.status, out: r.stdout }).toEqual({ status: 0, out: "" });
  });
});

describe("GitHub Copilot wait-loop rule", () => {
  test("denies the pgrep wait loop and names the fix", () => {
    const r = copilot(evidenceLoop);
    expect(r.status).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.permissionDecision).toBe("deny");
    expect(o.permissionDecisionReason).toContain("run_in_background");
  });

  test.each(["for f in *; do echo $f; done", "sleep 2"])("leaves %s to the normal flow", (cmd) =>
    expect(copilot(cmd)).toEqual({ status: 0, out: "", err: "" }));
});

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

describe("a heredoc written to a file", () => {
  const program = "const end = Date.now() + 5000;\nwhile (Date.now() < end) {\n  await new Promise((r) => { sleep = setTimeout(r, 100); });\n}";
  const ruby = "while Time.now < deadline\n  sleep 0.5\nend";
  const sh = "while true; do sleep 1; done";
  const write = (head, body, end = "EOF") => `${head}\n${body}\n${end}`;
  const allowed = { status: 0, out: "", err: "" };

  test.each([
    ["cat > file <<'EOF'", write("cat > poll.mjs <<'EOF'", program)],
    ["the redirect after the heredoc", write('cat <<"EOF" >> "$DIR/poll.rb"', ruby)],
    ["tee with a dash heredoc", write("tee poll.rb <<-'EOF' >/dev/null", ruby, "\tEOF")],
    ["an unquoted body with no substitution", write("cd /work && cat > poll.rb <<EOF", ruby)],
    ["then run with its own interpreter", `${write("cat > poll.mjs <<'EOF'", program)}\nnode poll.mjs`],
    ["a shell script that is only written", write("cat > wait.sh <<'EOF'", sh)],
  ])("is not a loop: %s", (_, cmd) => {
    expect(claude(cmd)).toEqual(allowed);
    expect(copilot(cmd)).toEqual(allowed);
  });

  const script = write("cat > w.sh <<'EOF'", sh);
  test.each([
    ["fed to bash", write("bash <<EOF", sh)],
    ["fed to bash with its output in a file", write("bash <<'EOF' > log", sh)],
    ["fed to a remote shell", write("ssh host <<'EOF' > log", sh)],
    ["piped from cat to a shell", write("cat <<'EOF' | bash > log", sh)],
    ["not redirected anywhere", write("cat <<'EOF'", sh)],
    ["written then run with bash", `${script}\nbash w.sh`],
    ["written then run on the same line", write("cat > w.sh <<'EOF' && sh ./w.sh", sh)],
    ["written then sourced", `${script}\n. ./w.sh`],
    ["written then made executable", `${script}\nchmod +x w.sh && ./w.sh`],
    ["written then executed by path", `${script}\ntimeout 60 ./w.sh`],
    ["written then run through a variable", `f=w.sh\n${write('cat > "$f" <<\'EOF\'', sh)}\nbash "$f"`],
    ["an unquoted body that substitutes a loop", write("cat > out <<EOF", `$(${sh})`)],
    ["a loop after the heredoc", `${write("cat > note <<'EOF'", "text")}\n${sh}`],
    ["a heredoc with no terminator", `cat > w.sh <<'EOF'\n${sh}`],
  ])("is still denied when %s", (_, cmd) => deniedClaude(claude(cmd)));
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

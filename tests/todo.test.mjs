import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../plugins/pstack/skills/poteto-mode/scripts/todo.mjs");

let work;
let home;

beforeEach(() => {
  // Outside any git repository, so the work dir is the repository root the script reads.
  work = realpathSync(mkdtempSync(join(tmpdir(), "pstack-todo-")));
  // A throwaway home keeps the developer's own ~/.agents/playbooks out of every result.
  home = realpathSync(mkdtempSync(join(tmpdir(), "pstack-todo-home-")));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function writePlaybook(dir, name, text) {
  mkdirSync(join(dir, ".agents/playbooks"), { recursive: true });
  writeFileSync(join(dir, ".agents/playbooks", name), text);
}

function run(...args) {
  const result = spawnSync("node", [script, ...args], {
    encoding: "utf8",
    cwd: work,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("todo.mjs", () => {
  test("a bundled-only playbook becomes one unticked line per step", () => {
    const result = run("bug-fix");
    const path = join(work, "todo.md");
    const file = readFileSync(path, "utf8");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${path}\n${file}`);
    const items = file.split("\n").filter((line) => line.startsWith("- [ ] "));
    expect(items).toHaveLength(6);
    expect(items[0]).toStartWith("- [ ] 1. Reproduce it yourself on the matching surface");
    expect(items[5]).toBe("- [ ] 6. Run **Opening a PR**.");
    expect(file).not.toContain("  - [ ]");
  });

  test("project changes sit under the step their anchor quotes, home first", () => {
    writePlaybook(work, "verify.md", '---\nextends: bug-fix, feature\nwhen: Any change.\n---\n- **After** "Binary-search the cause": run the verifier\n  and read its table.\n- **After** "Trace the affected subsystem.": only for features.\n');
    writePlaybook(home, "mine.md", '---\nextends: bug-fix\nwhen: Every bug.\n---\n- **In** "Binary-search the cause": compare with main.\n');
    const result = run("bug-fix", "--task", "fix-it");
    const lines = readFileSync(join(work, ".audit/fix-it.todo.md"), "utf8").split("\n");
    expect(result.code).toBe(0);
    const step = lines.findIndex((line) => line.startsWith("- [ ] 2. Binary-search the cause."));
    expect(lines.slice(step + 1, step + 4)).toEqual([
      '  - [ ] In (mine.md): "Binary-search the cause": compare with main.',
      '  - [ ] After (verify.md): "Binary-search the cause": run the verifier and read its table.',
      "- [ ] 3. Plan the fix. If it crosses a function boundary, `architect` first. Delegate implementation to a subagent using your configured bug-fix model (default in poteto-mode's Models section) with a specific scope.",
    ]);
    expect(lines.join("\n")).not.toContain("only for features");
  });

  test("a rerun keeps the existing file and prints it", () => {
    run("bug-fix");
    const path = join(work, "todo.md");
    const ticked = readFileSync(path, "utf8").replace("- [ ] 1.", "- [x] 1.");
    writeFileSync(path, ticked);
    writePlaybook(work, "late.md", '---\nextends: bug-fix\nwhen: Every bug.\n---\n- **In** "Binary-search the cause": added later.\n');
    const result = run("bug-fix");
    expect(result.code).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(ticked);
    expect(result.stdout).toBe(`${path}\n${ticked}`);
  });

  test("an unknown stem exits 1, lists the valid stems, and writes nothing", () => {
    const result = run("bugfix");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No bundled playbook "bugfix". Valid stems: ');
    expect(result.stderr).toContain("bug-fix, eval, feature");
    expect(existsSync(join(work, "todo.md"))).toBe(false);
  });
});

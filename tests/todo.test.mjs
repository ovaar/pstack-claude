import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../plugins/pstack/skills/poteto-mode/scripts/todo.mjs");

let nonGitWorkDir;
let fakeHome;

beforeEach(() => {
  nonGitWorkDir = realpathSync(mkdtempSync(join(tmpdir(), "pstack-todo-")));
  fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "pstack-todo-home-")));
});

afterEach(() => {
  rmSync(nonGitWorkDir, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

function writePlaybook(dir, name, text) {
  mkdirSync(join(dir, ".agents/playbooks"), { recursive: true });
  writeFileSync(join(dir, ".agents/playbooks", name), text);
}

function run(...args) {
  const result = spawnSync("node", [script, ...args], {
    encoding: "utf8",
    cwd: nonGitWorkDir,
    env: { PATH: process.env.PATH, HOME: fakeHome, USERPROFILE: fakeHome },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("todo.mjs", () => {
  test("a bundled-only playbook becomes one unticked line per step", () => {
    const result = run("bug-fix");
    const path = join(nonGitWorkDir, "todo.md");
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
    writePlaybook(nonGitWorkDir, "verify.md", '---\nextends: bug-fix, feature\nwhen: Any change.\n---\n- **After** "Binary-search the cause": run the verifier\n  and read its table.\n- **After** "Trace the affected subsystem.": only for features.\n');
    writePlaybook(fakeHome, "mine.md", '---\nextends: bug-fix\nwhen: Every bug.\n---\n- **In** "Binary-search the cause": compare with main.\n');
    const result = run("bug-fix", "--task", "fix-it");
    const lines = readFileSync(join(nonGitWorkDir, ".audit/fix-it.todo.md"), "utf8").split("\n");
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
    const path = join(nonGitWorkDir, "todo.md");
    const ticked = readFileSync(path, "utf8").replace("- [ ] 1.", "- [x] 1.");
    writeFileSync(path, ticked);
    writePlaybook(nonGitWorkDir, "late.md", '---\nextends: bug-fix\nwhen: Every bug.\n---\n- **In** "Binary-search the cause": added later.\n');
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
    expect(existsSync(join(nonGitWorkDir, "todo.md"))).toBe(false);
  });

  test("tick closes a step and the change lines under it, and lists what stays open", () => {
    writePlaybook(nonGitWorkDir, "verify.md", '---\nextends: bug-fix\nwhen: Any change.\n---\n- **After** "Binary-search the cause": run the verifier.\n');
    run("bug-fix");
    const ticked = run("tick", "1", "2");
    const lines = readFileSync(join(nonGitWorkDir, "todo.md"), "utf8").split("\n");
    expect(ticked.code).toBe(0);
    expect(lines.filter((line) => line.includes("- [x] "))).toHaveLength(3);
    expect(lines.find((line) => line.includes("(verify.md)"))).toStartWith("  - [x] After");
    expect(ticked.stdout).toStartWith("4 line(s) still open:\n- [ ] 3. Plan the fix.");

    const skipped = run("tick", "3", "4", "5", "--skip", "one-line fix");
    expect(skipped.stdout).toBe("1 line(s) still open:\n- [ ] 6. Run **Opening a PR**.\n");
    const file = readFileSync(join(nonGitWorkDir, "todo.md"), "utf8");
    expect(file).toContain("- [ ] 5. Stage the commits");
    expect(file.match(/skip: one-line fix\n/g)).toHaveLength(3);
    expect(run("tick", "6").stdout).toBe("Every line is closed.\n");
  });

  test("tick refuses an unknown step or a missing checklist and changes nothing", () => {
    expect(run("tick", "1").code).toBe(1);
    run("bug-fix", "--task", "t");
    const path = join(nonGitWorkDir, ".audit/t.todo.md");
    const before = readFileSync(path, "utf8");
    const result = run("tick", "1", "9", "--task", "t");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("No step 9");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(run("tick", "1", "--skip", " ", "--task", "t").code).toBe(1);
  });
});

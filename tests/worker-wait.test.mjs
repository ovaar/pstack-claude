import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../plugins/pstack/skills/poteto-mode");
const worker = readFileSync(join(root, "worker.md"), "utf8");

describe("worker.md wait rule", () => {
  test("names the one sanctioned wait and its refusal fallback", () => {
    expect(worker).toContain("`watch-pr`");
    expect(worker).toContain("`--timeout`");
    expect(worker).toContain("background");
    expect(worker).toContain("`awaiting review`");
    expect(worker).toContain("head SHA");
  });

  test("still bans ad-hoc waits", () => {
    expect(worker).toMatch(/Never wait on it with `sleep`, a loop/);
  });

  test("the Babysit playbook, which workers run, bounds watch-pr with --timeout and names the bot flag", () => {
    const text = readFileSync(join(root, "playbooks", "babysit.md"), "utf8");
    expect(text).toContain("watch-pr");
    expect(text).toContain("--timeout");
    expect(text).toContain("--expect-review");
  });
});

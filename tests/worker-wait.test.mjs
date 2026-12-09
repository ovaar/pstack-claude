// A background delegate may have no way to wait: a permission classifier can refuse its watcher, and the forge's
// event listener can be off. So no skill text may brief a delegate to wait on CI or a review bot, and the agent
// that started it owns that wait. Lesson autopilot-owner-cannot-wait-for-review came back once after a fix to
// one playbook, through another playbook's brief, so this scans every skill file instead of pinning one.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const skillsDir = join(import.meta.dir, "../plugins/pstack/skills");
const root = join(skillsDir, "poteto-mode");
const worker = readFileSync(join(root, "worker.md"), "utf8");

// A sentence names a delegate, or sits in worker.md, which only delegates read.
const DELEGATE = /(?<![-\w])(delegates?|owners?|subagents?|sub-agents?|workers?|background agents?)\b/i;
// It asks for a wait on the PR: babysit it, drive it to merge-ready, wait for review or CI, or start a watcher.
const WAIT =
  /\bbabysit(s|ting)?\b(?!\.md)|\b(to|until) merge-ready\b|\bwait(s|ing)? (for|on)\b[^.]*\b(reviews?|ci|checks?|bots?)\b|\bstart\b[^.]*\bwatch-pr\b/i;
// A negated or hand-back sentence forbids the wait rather than asking for it.
const FORBIDS = /\b(no|not|never|nor)\b|n't\b|\bhands? back\b/i;

function sentences(text) {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .filter(Boolean);
}

function delegateWaits(rel, text) {
  const all = rel === "poteto-mode/worker.md";
  return sentences(text).filter((s) => (all || DELEGATE.test(s)) && WAIT.test(s) && !FORBIDS.test(s));
}

function skillFiles(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath ?? e.path, e.name));
}

describe("delegates hand back at PR-open", () => {
  test("the detector flags a brief that asks a delegate to wait, and passes one that forbids it", () => {
    const flagged = (s, rel = "x.md") => delegateWaits(rel, s).length > 0;
    expect(flagged("Brief each background delegate to babysit its PR to merge-ready.")).toBe(true);
    expect(flagged("The owner waits for the review bot before it reports.")).toBe(true);
    expect(flagged("To wait for a review bot, start a single `watch-pr` run.", "poteto-mode/worker.md")).toBe(true);
    expect(flagged("An owner starts no wait on CI or a review bot.")).toBe(false);
    expect(flagged("A subagent that opens a PR does NOT babysit.")).toBe(false);
    expect(flagged("Where `playbooks/babysit.md` says to report a rebase, the owner rebases.")).toBe(false);
  });

  test("no skill file briefs a delegate to wait on CI or a review bot", () => {
    const hits = skillFiles(skillsDir).flatMap((f) => {
      const rel = relative(skillsDir, f);
      return delegateWaits(rel, readFileSync(f, "utf8")).map((s) => `${rel}: ${s}`);
    });
    expect(hits).toEqual([]);
  });

  test("worker.md hands back the PR and its head SHA and starts no wait", () => {
    expect(worker).toContain("hand back the PR and its head SHA. Start no wait on CI or a review bot");
    expect(worker).toContain("even when your kickoff asks for merge-ready");
  });

  test("Opening a PR, which every playbook runs, gives the wait to the agent that started the delegate", () => {
    const text = readFileSync(join(root, "playbooks", "opening-a-pr.md"), "utf8");
    expect(text).toContain("The agent that started it owns that wait.");
    expect(text).toContain("`watch-pr --status-only` each time you wake");
    expect(text).toContain("Never poll in a loop.");
  });

  test("still bans ad-hoc waits", () => {
    expect(worker).toMatch(/Never wait on it with `sleep`, a loop/);
  });

  test("the Babysit playbook bounds watch-pr with --timeout and names the bot flag", () => {
    const text = readFileSync(join(root, "playbooks", "babysit.md"), "utf8");
    expect(text).toContain("watch-pr");
    expect(text).toContain("--timeout");
    expect(text).toContain("--expect-review");
  });
});

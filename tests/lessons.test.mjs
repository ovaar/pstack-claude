import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const poteto = join(repoRoot, "plugins/pstack/skills/poteto-mode");
const script = join(poteto, "scripts/lessons.mjs");
const SKILL = "plugins/pstack/skills/poteto-mode/SKILL.md";

let store;
let scratch;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "pstack-lessons-"));
  store = join(scratch, "store");
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function lessons(args, env = {}) {
  const result = spawnSync("node", [script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: scratch, PSTACK_LESSONS_DIR: store, ...env },
  });
  return { code: result.status, out: result.stdout.trimEnd(), err: result.stderr.trimEnd() };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const target = "skills/poteto-mode/playbooks/opening-a-pr.md";
const add = (key, evidence = "ev-1", extra = []) =>
  lessons(["add", "--key", key, "--target", target, "--summary", "step names a tool", "--evidence", evidence, ...extra]);
const NEXT = /^\d+ lessons? (?:needs?|ha(?:s|ve)) /;
const lessonLines = (out) => out.split("\n").filter((line) => !NEXT.test(line)).join("\n");
const nextStep = (out) => out.split("\n").filter((line) => NEXT.test(line));
const listed = (args = []) => lessonLines(lessons(["list", ...args]).out);
const tree = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []);

describe("add and list", () => {
  test("one sighting reads open, seen once, and repeats converge", () => {
    expect(add("opening-pr").code).toBe(0);
    expect(listed()).toBe(`open  seen 1  opening-pr  ${target}  step names a tool`);
    add("opening-pr");
    expect(listed()).toContain("seen 1  opening-pr");
    expect(tree(store)).toHaveLength(2);
    add("opening-pr", "ev-2");
    expect(listed()).toContain("open  seen 2  opening-pr");
  });

  test("an empty store prints nothing and exits 0", () => {
    expect(lessons(["list"])).toEqual({ code: 0, out: "", err: "" });
    expect(lessons(["list", "--json"])).toEqual({ code: 0, out: "", err: "" });
  });

  test("most seen first, ties by key", () => {
    add("zeta-one");
    add("alpha-one");
    add("mid-one");
    add("mid-one", "ev-2");
    const keys = listed().split("\n").map((l) => l.split("  ")[2]);
    expect(keys).toEqual(["mid-one", "alpha-one", "zeta-one"]);
  });

  test("a proposal prints on an indented line", () => {
    add("with-proposal", "ev-1", ["--proposal", "make it a check"]);
    expect(listed().split("\n")[1]).toBe("  proposal: make it a check");
  });

  test("--json carries the documented fields from the newest sighting", async () => {
    add("json-one", "ev-1");
    await sleep(15);
    add("json-one", "ev-2", ["--proposal", "p"]);
    lessons(["propose", "--key", "json-one", "--pr", "https://example.com/pull/9"]);
    const [entry] = JSON.parse(listed(["--json"]));
    expect(Object.keys(entry).sort()).toEqual(["evidence", "key", "pr", "proposal", "seen", "status", "summary", "target", "versions"]);
    expect(entry).toMatchObject({ key: "json-one", status: "proposed", seen: 2, target, summary: "step names a tool", evidence: "ev-2", proposal: "p", pr: "https://example.com/pull/9" });
    expect(Array.isArray(entry.versions)).toBe(true);
    expect(entry.versions.length).toBeGreaterThan(0);
  });

  test("a sighting holds no working directory, session or user", () => {
    add("clean-one");
    const dir = join(store, "clean-one");
    const file = readdirSync(dir).find((n) => n.startsWith("seen-"));
    expect(/^seen-[0-9a-f]{12}\.json$/.test(file)).toBe(true);
    const sighting = JSON.parse(readFileSync(join(dir, file), "utf8"));
    expect(Object.keys(sighting).sort()).toEqual(["at", "evidence", "key", "summary", "target", "version"]);
  });
});

describe("lifecycle", () => {
  test("propose, close, regress and propose again", async () => {
    const url = "https://github.com/example/pstack/pull/1";
    add("life-one");
    expect(lessons(["propose", "--key", "life-one", "--pr", url]).code).toBe(0);
    expect(listed()).toBe(`proposed  seen 1  life-one  ${target}  step names a tool\n  pr: ${url}`);
    add("life-one", "ev-2");
    expect(listed()).toContain("proposed  seen 2");

    await sleep(15);
    expect(lessons(["close", "--key", "life-one"]).code).toBe(0);
    expect(listed()).toBe("");
    expect(listed(["--all"])).toContain("closed  seen 2  life-one");

    await sleep(15);
    add("life-one", "ev-3");
    expect(listed()).toBe(`regressed  seen 3  life-one  ${target}  step names a tool\n  pr: ${url}`);

    const next = "https://github.com/example/pstack/pull/2";
    lessons(["propose", "--key", "life-one", "--pr", next]);
    expect(listed()).toContain("proposed  seen 3");
    expect(listed()).toContain(`pr: ${next}`);
  });

  test("the same sighting repeated after a close regresses the lesson", async () => {
    add("again-one");
    await sleep(15);
    lessons(["close", "--key", "again-one"]);
    await sleep(15);
    add("again-one");
    expect(listed()).toContain("regressed  seen 1  again-one");
  });
});

describe("usage errors exit 2 and write nothing", () => {
  const full = ["--target", target, "--summary", "s", "--evidence", "e"];
  test.each([
    ["no arguments", []],
    ["an unknown command", ["frobnicate"]],
    ["a key with capitals", ["add", "--key", "Bad-Key", ...full]],
    ["a key that is too short", ["add", "--key", "ab", ...full]],
    ["a key that starts with a hyphen", ["add", "--key", "-bad-key", ...full]],
    ["a missing key", ["add", ...full]],
    ["an absolute target", ["add", "--key", "good-key", "--target", "/home/someone/project/file.md", "--summary", "s", "--evidence", "e"]],
    ["a target that climbs out of the plugin", ["add", "--key", "good-key", "--target", "skills/../../secret.md", "--summary", "s", "--evidence", "e"]],
    ["a missing evidence", ["add", "--key", "good-key", "--target", target, "--summary", "s"]],
    ["an unknown flag", ["add", "--key", "good-key", ...full, "--color", "red"]],
    ["a flag with no value", ["add", "--key", "good-key", ...full, "--proposal"]],
    ["an unknown flag on list", ["list", "--verbose"]],
    ["a flag on source", ["source", "--all"]],
    ["propose on an unknown key", ["propose", "--key", "no-such-key", "--pr", "https://example.com/1"]],
    ["close on an unknown key", ["close", "--key", "no-such-key"]],
  ])("%s", (_, args) => {
    const result = lessons(args);
    expect(result.code).toBe(2);
    expect(result.err.length).toBeGreaterThan(0);
    expect(tree(store)).toEqual([]);
  });

  test("a non-https URL leaves the lesson unchanged", () => {
    add("url-one");
    const before = tree(store);
    for (const url of ["http://example.com/1", "ftp://example.com/1", "example.com/pull/1", "https://"]) {
      expect(lessons(["propose", "--key", "url-one", "--pr", url]).code).toBe(2);
    }
    expect(tree(store)).toEqual(before);
    expect(listed()).toContain("open  seen 1");
  });
});

describe("the output names the next step", () => {
  const playbook = join(poteto, "playbooks/self-improve.md");

  test("an open lesson sends add and list to the playbook, which exists", () => {
    const added = nextStep(add("next-one").out);
    expect(added).toEqual([expect.stringContaining(`1 lesson needs a fix. Before the final reply, follow ${playbook}`)]);
    expect(existsSync(playbook)).toBe(true);
    add("next-two");
    expect(nextStep(lessons(["list"]).out)).toEqual([expect.stringContaining("2 lessons need a fix.")]);
  });

  test("a lesson with a PR out asks only for the PR's state", () => {
    add("next-one");
    lessons(["propose", "--key", "next-one", "--pr", "https://github.com/example/pstack/pull/1"]);
    expect(nextStep(lessons(["list"]).out)).toEqual([`1 lesson has a PR out. Before the final reply, do step 2 of ${playbook}.`]);
  });

  test("a regressed lesson needs a fix again, and a closed one asks for nothing", async () => {
    add("next-one");
    lessons(["close", "--key", "next-one"]);
    expect(lessons(["list", "--all"]).out).toBe(`closed  seen 1  next-one  ${target}  step names a tool`);
    await sleep(15);
    expect(nextStep(add("next-one", "ev-2").out)).toEqual([expect.stringContaining("1 lesson needs a fix.")]);
  });

  test("--json carries no next step", () => {
    add("next-one");
    expect(() => JSON.parse(lessons(["list", "--json"]).out)).not.toThrow();
  });
});

describe("what a sighting records", () => {
  const json = () => JSON.parse(lessons(["list", "--json"]).out);

  test("a different summary or target is a different sighting", () => {
    add("same-one");
    lessons(["add", "--key", "same-one", "--target", target, "--summary", "another summary", "--evidence", "ev-1"]);
    expect(json()[0].seen).toBe(2);
    lessons(["add", "--key", "same-one", "--target", "skills/poteto-mode/SKILL.md", "--summary", "another summary", "--evidence", "ev-1"]);
    expect(json()[0].seen).toBe(3);
  });

  test("versions lists the plugin's version once", () => {
    add("version-one");
    add("version-one", "ev-2");
    const { version } = JSON.parse(readFileSync(join(repoRoot, "plugins/pstack/.claude-plugin/plugin.json"), "utf8"));
    expect(json()[0].versions).toEqual([version]);
  });

  test("the proposal survives a later sighting that has none", () => {
    add("keep-one", "ev-1", ["--proposal", "make it a check"]);
    add("keep-one", "ev-2");
    expect(json()[0].proposal).toBe("make it a check");
  });
});

describe("readers skip what is not a sighting", () => {
  test("a stray temp file and garbage JSON change nothing", () => {
    add("junk-one");
    const before = listed();
    const dir = join(store, "junk-one");
    const whole = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
    writeFileSync(join(dir, "seen-aaaaaaaaaaaa.json.123.tmp"), '{"half');
    writeFileSync(join(dir, "seen-dddddddddddd.json.456.tmp"), whole);
    writeFileSync(join(dir, "seen-bbbbbbbbbbbb.json"), "not json");
    writeFileSync(join(dir, "seen-cccccccccccc.json"), '{"key":"junk-one"}');
    writeFileSync(join(dir, "pr.json"), '{"at":"2026-01-01T00:00:00.000Z"}');
    writeFileSync(join(dir, "closed.json"), "{}");
    expect(listed()).toBe(before);
    mkdirSync(join(store, "empty-dir"));
    writeFileSync(join(store, "stray.json"), "{}");
    expect(listed()).toBe(before);
  });
});

describe("source", () => {
  const tree1 = () => {
    const root = join(scratch, "checkout");
    mkdirSync(join(root, "plugins/pstack/skills/poteto-mode"), { recursive: true });
    writeFileSync(join(root, SKILL), "# stub\n");
    return root;
  };

  test("PSTACK_SOURCE at a checkout prints it", () => {
    const root = tree1();
    expect(lessons(["source"], { PSTACK_SOURCE: root })).toMatchObject({ code: 0, out: realpathSync(root) });
  });

  test("a directory without the skill exits 1", () => {
    const empty = join(scratch, "empty");
    mkdirSync(empty);
    const result = lessons(["source"], { PSTACK_SOURCE: empty });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err.split("\n")).toHaveLength(1);
  });

  test("a managed plugin copy exits 1", () => {
    for (const managed of ["plugins/cache/x/pstack", "plugins/marketplaces/x"]) {
      const root = join(scratch, managed);
      mkdirSync(join(root, "plugins/pstack/skills/poteto-mode"), { recursive: true });
      writeFileSync(join(root, SKILL), "# stub\n");
      expect(lessons(["source"], { PSTACK_SOURCE: root }).code).toBe(1);
    }
  });

  test("with PSTACK_SOURCE unset it finds the checkout holding the script", () => {
    const result = lessons(["source"]);
    expect(result.code).toBe(0);
    expect(result.out).toBe(repoRoot);
  });
});

describe("the text names only commands the script accepts", () => {
  test.each(["SKILL.md", "playbooks/self-improve.md"])("%s", (file) => {
    const text = readFileSync(join(poteto, file), "utf8");
    const named = [...text.matchAll(/lessons\.mjs ([a-z-]+)/g)].map((m) => m[1]);
    for (const command of named) {
      expect(lessons([command, "--no-such-flag"]).err).toContain("unknown flag");
    }
  });

  test("the playbook names every command", () => {
    const text = readFileSync(join(poteto, "playbooks/self-improve.md"), "utf8");
    const named = new Set([...text.matchAll(/lessons\.mjs ([a-z-]+)/g)].map((m) => m[1]));
    expect([...named].sort()).toEqual(["close", "kickoff", "list", "propose", "prune-remote", "source"]);
  });
});

describe("kickoff", () => {
  const kickoff = (key, env = {}) => lessons(["kickoff", "--key", key], env);

  test("prints the goal, entry, branch, source, steps, PR sentence and propose command in order", () => {
    add("kick-one", "ev-1", ["--proposal", "make it a check"]);
    const { code, out, err } = kickoff("kick-one");
    expect(code).toBe(0);
    expect(err).toBe("");
    const at = [
      "Goal: a poteto-mode run recorded one way pstack itself got in its way.",
      '"key": "kick-one"',
      "lesson/kick-one",
      `Source checkout: ${repoRoot}`,
      "\n7. ",
      "\n8. ",
      "You open this PR yourself.",
      `node ${script} propose --key kick-one --pr <url>`,
    ].map((part) => out.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(out).not.toContain("worker.md");
  });

  test("the entry is the lesson's list --json entry", () => {
    add("kick-two");
    const [entry] = JSON.parse(lessons(["list", "--json"]).out);
    expect(kickoff("kick-two").out).toContain(JSON.stringify(entry, null, 2));
  });

  test("steps 7 and 8 equal the playbook's text", () => {
    add("kick-three");
    const playbook = readFileSync(join(poteto, "playbooks/self-improve.md"), "utf8").split("\n");
    const steps = playbook.filter((l) => /^[78]\. /.test(l));
    expect(steps).toHaveLength(2);
    expect(kickoff("kick-three").out).toContain(steps.join("\n"));
  });

  test("with no checkout it says none was found", () => {
    add("kick-four");
    const empty = join(scratch, "empty");
    mkdirSync(empty);
    expect(kickoff("kick-four", { PSTACK_SOURCE: empty }).out).toContain("Source checkout: none found");
  });

  test("an unknown key exits 2 and writes nothing", () => {
    const result = kickoff("no-such-lesson");
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("unknown lesson");
    expect(tree(store)).toEqual([]);
  });

  test("it writes nothing for a known key", () => {
    add("kick-five");
    const before = tree(store);
    kickoff("kick-five");
    expect(tree(store)).toEqual(before);
  });

  test("a missing key exits 2", () => {
    expect(lessons(["kickoff"]).code).toBe(2);
  });
});

describe("prune-remote", () => {
  const git = (cwd, ...args) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
  let bare;
  let clone;
  let head;
  beforeEach(() => {
    bare = join(scratch, "remote.git");
    clone = join(scratch, "clone");
    spawnSync("git", ["init", "--bare", "-b", "main", bare]);
    spawnSync("git", ["clone", bare, clone], { stdio: "ignore" });
    const dir = join(clone, "plugins/pstack/skills/poteto-mode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "x");
    git(clone, "add", ".");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "base");
    git(clone, "push", "origin", "HEAD:main");
    git(clone, "push", "origin", "HEAD:refs/heads/lesson/some-key");
    head = git(clone, "rev-parse", "HEAD");
  });
  const prune = (...extra) => lessons(["prune-remote", "--key", "some-key", ...extra], { PSTACK_SOURCE: clone });
  const remoteHas = () => git(bare, "branch", "--list", "lesson/some-key") !== "";

  test("deletes the branch when its tip is the PR head, and leaves main", () => {
    const result = prune("--head", head);
    expect(result.code).toBe(0);
    expect(result.out).toContain("deleted origin lesson/some-key");
    expect(remoteHas()).toBe(false);
    expect(git(bare, "rev-parse", "main")).toBe(head);
  });

  test("keeps the branch when its tip is another commit", () => {
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "more");
    git(clone, "push", "origin", "HEAD:refs/heads/lesson/some-key");
    const result = prune("--head", head);
    expect(result.code).toBe(1);
    expect(result.err).toContain("kept origin lesson/some-key");
    expect(remoteHas()).toBe(true);
  });

  test("a branch already gone exits 0, so a rerun converges", () => {
    expect(prune("--head", head).code).toBe(0);
    const again = prune("--head", head);
    expect(again.code).toBe(0);
    expect(again.out).toContain("has no lesson/some-key");
  });

  test("a short or missing head exits 2 and deletes nothing", () => {
    expect(prune("--head", "abc123").code).toBe(2);
    expect(lessons(["prune-remote", "--key", "some-key"], { PSTACK_SOURCE: clone }).code).toBe(2);
    expect(remoteHas()).toBe(true);
  });
});

describe("context", () => {
  const context = () => lessons(["context"]);
  const entry = (key) => `- ${key} (${target}): step names a tool`;

  test("an empty store prints nothing and exits 0", () => {
    expect(context()).toEqual({ code: 0, out: "", err: "" });
  });

  test("one open lesson prints a heading and its line", () => {
    add("open-one");
    const [heading, ...rest] = context().out.split("\n");
    expect(heading).toMatch(/pstack itself/);
    expect(heading.startsWith("- ")).toBe(false);
    expect(rest).toEqual([entry("open-one")]);
  });

  test("twelve lessons print the ten most seen and a count of the rest", () => {
    for (let i = 10; i < 22; i++) add(`lesson-${i}`);
    add("lesson-21", "ev-2");
    const lines = context().out.split("\n").slice(1);
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe(entry("lesson-21"));
    expect(lines.slice(1, 10)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18].map((i) => entry(`lesson-${i}`)));
    expect(lines[10]).toBe("… and 2 more");
  });

  test("a proposed or regressed lesson prints, a closed one does not", async () => {
    add("proposed-one");
    lessons(["propose", "--key", "proposed-one", "--pr", "https://example.com/pull/1"]);
    add("closed-one");
    lessons(["close", "--key", "closed-one"]);
    add("regressed-one");
    lessons(["close", "--key", "regressed-one"]);
    await sleep(15);
    add("regressed-one", "ev-2");
    const out = context().out;
    expect(out).toContain(entry("proposed-one"));
    expect(out).toContain(entry("regressed-one"));
    expect(out).not.toContain("closed-one");
  });

  test("it never sends the session to fix pstack", () => {
    add("open-one");
    expect(lessons(["list"]).out).toContain("needs a fix");
    expect(context().out).not.toContain("needs a fix");
    expect(context().out).not.toContain("self-improve");
  });

  test("a corrupt store prints nothing and exits 0", () => {
    mkdirSync(join(store, "broken-one"), { recursive: true });
    writeFileSync(join(store, "broken-one", "seen-aaaaaaaaaaaa.json"), "{not json");
    expect(context()).toEqual({ code: 0, out: "", err: "" });
    rmSync(store, { recursive: true });
    writeFileSync(store, "a file where the store should be");
    expect(context()).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("stop", () => {
  const lessonsAt = "/opt/pstack/skills/poteto-mode/scripts/lessons.mjs";
  const ran = (step) => `node "${lessonsAt}" ${step}`;
  const recorded = ran(`add --key open-one --target ${target} --summary s --evidence e`);
  const bash = (command) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command } }] },
  });
  const userSaid = (text) => ({ type: "user", message: { role: "user", content: text } });
  const toolSaid = (text) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] },
  });
  const transcript = (entries) => {
    const path = join(scratch, "transcript.jsonl");
    writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    return path;
  };
  const input = (path, active = false) => JSON.stringify({ hook_event_name: "Stop", session_id: "s", transcript_path: path, stop_hook_active: active });
  const stopWith = (stdin, env = {}, command = ["node", script, "stop"]) => {
    const r = spawnSync(command[0], command.slice(1), {
      input: stdin,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: scratch, PSTACK_LESSONS_DIR: store, ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const lets = { code: 0, out: "", err: "" };
  const holds = (result) => {
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    const decision = JSON.parse(result.out);
    expect(Object.keys(decision).sort()).toEqual(["decision", "reason"]);
    expect(decision.decision).toBe("block");
    const playbook = decision.reason.match(/(\/\S+\/self-improve\.md)/)?.[1];
    expect(playbook && existsSync(playbook)).toBe(true);
    expect(decision.reason).toContain("lessons.mjs source");
  };

  test("an open lesson and a session that ran add and nothing after holds the stop", () => {
    add("open-one");
    holds(stopWith(input(transcript([userSaid("go"), bash(recorded)]))));
  });

  test("an add after the fix started holds the stop again", () => {
    add("open-one");
    holds(stopWith(input(transcript([bash(recorded), bash(ran("source")), bash(ran("add --key other-one"))]))));
  });

  test.each(["source", "kickoff --key open-one", "propose --key open-one --pr https://example.com/pull/1"])(
    "add followed by %s lets the stop through",
    (step) => {
      add("open-one");
      expect(stopWith(input(transcript([bash(recorded), bash(ran(step))])))).toEqual(lets);
    },
  );

  test("add and source in one command lets the stop through", () => {
    add("open-one");
    expect(stopWith(input(transcript([bash(`${recorded} && ${ran("source")}`)])))).toEqual(lets);
  });

  test("an empty store lets a session that ran add through", () => {
    expect(stopWith(input(transcript([bash(recorded)])))).toEqual(lets);
  });

  test("a closed or proposed lesson alone lets the stop through", () => {
    add("closed-one");
    lessons(["close", "--key", "closed-one"]);
    add("proposed-one");
    lessons(["propose", "--key", "proposed-one", "--pr", "https://example.com/pull/1"]);
    expect(stopWith(input(transcript([bash(recorded)])))).toEqual(lets);
  });

  test("stop_hook_active lets the stop through", () => {
    add("open-one");
    expect(stopWith(input(transcript([bash(recorded)]), true))).toEqual(lets);
  });

  test("add quoted in a prompt, a tool result or a skill body lets the stop through", () => {
    add("open-one");
    const path = transcript([
      userSaid(`run ${recorded}`),
      toolSaid(`Base directory for this skill\n${recorded}`),
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: recorded }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Agent", input: { prompt: recorded, command: recorded } }] } },
      bash("ls lessons.mjs"),
    ]);
    expect(stopWith(input(path))).toEqual(lets);
  });

  test.each([
    ["empty stdin", ""],
    ["stdin that is not JSON", "Stop hook\n"],
    ["JSON without a transcript", "{}"],
    ["a missing transcript file", null],
  ])("%s lets the stop through", (_, stdin) => {
    add("open-one");
    expect(stopWith(stdin ?? input(join(scratch, "no-such.jsonl")))).toEqual(lets);
  });

  describe("interim wait notification", () => {
    const interim = {
      type: "user",
      message: {
        role: "user",
        content:
          '<task-notification>\n<status>completed</status>\n<summary>Agent "x" is waiting on its own background work</summary>\n' +
          "<note>This agent stopped with background work of its own still running.</note>\n</task-notification>",
      },
    };
    const done = { type: "user", message: { role: "user", content: '<task-notification>\n<status>completed</status>\n<summary>Agent "x" finished</summary>\n</task-notification>' } };
    const said = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I continue when it hands back its report" }] } };

    test("an interim wait with no check after it holds the stop, naming the check", () => {
      const result = stopWith(input(transcript([userSaid("go"), interim, said])));
      const decision = JSON.parse(result.out);
      expect(decision.decision).toBe("block");
      expect(decision.reason).toContain("alive and moving");
      expect(decision.reason).toContain("fresh subagent");
    });

    test("an interim wait followed by a check lets the stop through", () => {
      expect(stopWith(input(transcript([interim, bash("ps -o time,command -p 4242; tail -n 5 /tmp/out")])))).toEqual(lets);
    });

    test("a real report after the interim wait lets the stop through", () => {
      expect(stopWith(input(transcript([interim, done, said])))).toEqual(lets);
    });

    test("stop_hook_active lets a repeat stop through", () => {
      expect(stopWith(input(transcript([interim, said]), true))).toEqual(lets);
    });
  });

  test("PSTACK_SESSION_HOOK=off lets the stop through", () => {
    add("open-one");
    expect(stopWith(input(transcript([bash(recorded)])), { PSTACK_SESSION_HOOK: "off" })).toEqual(lets);
  });

  test("the shipped Stop hook runs a command the script accepts", () => {
    const hooks = JSON.parse(readFileSync(join(repoRoot, "plugins/pstack/hooks/hooks.json"), "utf8")).hooks.Stop;
    expect(hooks).toHaveLength(1);
    expect(hooks[0].matcher).toBeUndefined();
    const [{ command }] = hooks[0].hooks;
    const named = command.match(/lessons\.mjs"? ([a-z-]+)/)?.[1];
    expect(lessons([named, "--no-such-flag"]).err).toContain("unknown flag");
    add("open-one");
    const shell = ["sh", "-c", command];
    holds(stopWith(input(transcript([bash(recorded)])), { CLAUDE_PLUGIN_ROOT: join(repoRoot, "plugins/pstack") }, shell));
    expect(stopWith("", { CLAUDE_PLUGIN_ROOT: join(repoRoot, "plugins/pstack") }, shell)).toEqual(lets);
  });
});

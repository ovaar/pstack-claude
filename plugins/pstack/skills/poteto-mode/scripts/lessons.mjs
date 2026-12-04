#!/usr/bin/env node
// Records the ways pstack itself got in a run's way, one file per sighting.
// A lesson's status is derived from the files that exist and is never stored.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "../../..");
const SKILL = "plugins/pstack/skills/poteto-mode/SKILL.md";
const ID = /^[a-z0-9][a-z0-9-]{2,59}$/;
const USAGE = `usage:
  lessons.mjs add --key <key> --target <path> --summary <text> --evidence <text> [--proposal <text>]
  lessons.mjs list [--all] [--json]
  lessons.mjs propose --key <key> --pr <url>
  lessons.mjs close --key <key>
  lessons.mjs prune-remote --key <key> --head <sha> [--remote <name>]
  lessons.mjs source
  lessons.mjs kickoff --key <key>
  lessons.mjs context
  lessons.mjs stop < <hook input JSON>`;

const FLAGS = {
  add: { value: ["key", "target", "summary", "evidence", "proposal"], required: ["key", "target", "summary", "evidence"] },
  list: { bool: ["all", "json"] },
  propose: { value: ["key", "pr"], required: ["key", "pr"] },
  close: { value: ["key"], required: ["key"] },
  "prune-remote": { value: ["key", "head", "remote"], required: ["key", "head"] },
  source: {},
  kickoff: { value: ["key"], required: ["key"] },
  context: {},
  stop: {},
};

class UsageError extends Error {}
const fail = (message) => {
  throw new UsageError(message);
};

export function storeRoot() {
  return process.env.PSTACK_LESSONS_DIR || join(homedir(), ".agents/pstack/lessons");
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = FLAGS[command];
  if (!spec) fail(`unknown command: ${command}`);
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const name = arg.startsWith("--") ? arg.slice(2) : null;
    if (name && spec.bool?.includes(name)) flags[name] = true;
    else if (name && spec.value?.includes(name)) {
      const value = rest[++i];
      if (value === undefined) fail(`${arg} needs a value`);
      flags[name] = value;
    } else fail(`unknown flag: ${arg}`);
  }
  for (const name of spec.required ?? []) if (flags[name] === undefined) fail(`missing --${name}`);
  if (flags.key !== undefined && !ID.test(flags.key)) fail(`bad key: ${flags.key}`);
  if (flags.target !== undefined && (flags.target.startsWith("/") || flags.target.split(/[\\/]/).includes("..")))
    fail(`bad --target, want a path inside the plugin: ${flags.target}`);
  if (flags.head !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(flags.head)) fail(`bad --head, want a full commit id: ${flags.head}`);
  if (flags.remote !== undefined && !/^[\w][\w.-]*$/.test(flags.remote)) fail(`bad --remote: ${flags.remote}`);
  if (flags.pr !== undefined && !/^https:\/\/\S+$/.test(flags.pr)) fail(`bad --pr, want an https:// URL: ${flags.pr}`);
  return { command, flags };
}

export function pluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin/plugin.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}

// Each file has one writer: write a temp name beside it, then rename into place.
function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(temp, path);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const isText = (value) => typeof value === "string" && value.length > 0;
const isTime = (value) => isText(value) && !Number.isNaN(Date.parse(value));
const isSighting = (v) =>
  v && typeof v === "object" && ["key", "target", "summary", "evidence", "version"].every((f) => isText(v[f])) && isTime(v.at);

export function readLesson(store, id) {
  const dir = join(store, id);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const sightings = names
    .filter((name) => /^seen-[0-9a-f]{12}\.json$/.test(name))
    .map((name) => readJson(join(dir, name)))
    .filter(isSighting)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.evidence < b.evidence ? -1 : 1));
  if (sightings.length === 0) return null;
  const pr = readJson(join(dir, "pr.json"));
  const closed = readJson(join(dir, "closed.json"));
  const prUrl = isText(pr?.url) ? pr.url : undefined;
  const closedAt = isTime(closed?.at) ? Date.parse(closed.at) : undefined;
  const newest = sightings[sightings.length - 1];
  let status = "open";
  if (closedAt !== undefined) status = Date.parse(newest.at) > closedAt ? "regressed" : "closed";
  else if (prUrl) status = "proposed";
  return {
    key: id,
    status,
    seen: sightings.length,
    target: newest.target,
    summary: newest.summary,
    evidence: newest.evidence,
    proposal: sightings.findLast((s) => isText(s.proposal))?.proposal,
    pr: prUrl,
    versions: [...new Set(sightings.map((s) => s.version))],
  };
}

export function readLessons(store) {
  let ids = [];
  try {
    ids = readdirSync(store).filter((name) => ID.test(name));
  } catch {
    return [];
  }
  return ids
    .map((id) => readLesson(store, id))
    .filter(Boolean)
    .sort((a, b) => b.seen - a.seen || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const line = (l) => `${l.status}  seen ${l.seen}  ${l.key}  ${l.target}  ${l.summary}`;
function render(l) {
  const out = [line(l)];
  if (l.proposal) out.push(`  proposal: ${l.proposal}`);
  if (l.pr) out.push(`  pr: ${l.pr}`);
  return out.join("\n");
}

const PLAYBOOK = resolve(HERE, "../playbooks/self-improve.md");
const isDue = (l) => l.status === "open" || l.status === "regressed";

// The output names the next action, because a rule far from the moment of action is skipped.
function nextStep(lessons) {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const due = lessons.filter(isDue).length;
  const out = lessons.filter((l) => l.status === "proposed").length;
  if (due > 0)
    return [
      `${count(due, "lesson needs", "lessons need")} a fix. Before the final reply, follow ${PLAYBOOK}. It works in pstack's own checkout, never in your project, so a read-only task still runs it. A subagent reports the lesson to its parent instead.`,
    ];
  if (out > 0) return [`${count(out, "lesson has", "lessons have")} a PR out. Before the final reply, do step 2 of ${PLAYBOOK}.`];
  return [];
}

export function add(store, flags, now = new Date()) {
  const { key, target, summary, evidence, proposal } = flags;
  const hash = createHash("sha256").update(JSON.stringify([target, summary, evidence])).digest("hex").slice(0, 12);
  const path = join(store, key, `seen-${hash}.json`);
  const closed = readJson(join(store, key, "closed.json"));
  const sighting = { key, target, summary, evidence, version: pluginVersion(), at: now.toISOString() };
  if (proposal !== undefined) sighting.proposal = proposal;
  const prior = readJson(path);
  // The same sighting converges on one file. After a close it is written again, so the lesson regresses.
  const settled = isSighting(prior) && !(isTime(closed?.at) && Date.parse(prior.at) <= Date.parse(closed.at));
  if (!settled) writeAtomic(path, sighting);
  return readLesson(store, key);
}

export function propose(store, flags, now = new Date()) {
  if (!readLesson(store, flags.key)) fail(`unknown lesson: ${flags.key}`);
  writeAtomic(join(store, flags.key, "pr.json"), { url: flags.pr, at: now.toISOString() });
  rmSync(join(store, flags.key, "closed.json"), { force: true });
  return readLesson(store, flags.key);
}

export function close(store, flags, now = new Date()) {
  if (!readLesson(store, flags.key)) fail(`unknown lesson: ${flags.key}`);
  writeAtomic(join(store, flags.key, "closed.json"), { at: now.toISOString() });
  return readLesson(store, flags.key);
}

// Deletes the remote's lesson/<key> only when its tip is `head`, the merged or closed PR's head commit, so the
// PR keeps every commit. The lease makes the check and the delete one step, so a push that lands between them wins.
export function pruneRemote(repo, flags) {
  const remote = flags.remote ?? "origin";
  const ref = `refs/heads/lesson/${flags.key}`;
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const tip = git("ls-remote", remote, ref).split(/\s/)[0];
  if (!tip) return { code: 0, out: `${remote} has no lesson/${flags.key}` };
  if (tip !== flags.head) return { code: 1, err: `kept ${remote} lesson/${flags.key}: its tip ${tip} is not the PR head ${flags.head}` };
  git("push", `--force-with-lease=${ref}:${flags.head}`, remote, `:${ref}`);
  return { code: 0, out: `deleted ${remote} lesson/${flags.key} at ${flags.head}` };
}

const MANAGED = /[\\/]plugins[\\/](?:cache|marketplaces)(?:[\\/]|$)/;

function usable(candidate) {
  try {
    const real = realpathSync(candidate);
    if (MANAGED.test(real + sep)) return null;
    return existsSync(join(real, SKILL)) ? real : null;
  } catch {
    return null;
  }
}

export function sourceRoot() {
  if (process.env.PSTACK_SOURCE) return usable(resolve(process.env.PSTACK_SOURCE));
  for (let dir = HERE; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return usable(dir);
    if (dirname(dir) === dir) return null;
  }
}

// The body of a lesson subagent's kickoff. The chat adds the worker.md line and the operator's constraints.
// Steps 7 and 8 are read from the playbook, so the kickoff cannot drift from it.
export function kickoff(store, flags) {
  const lesson = readLesson(store, flags.key);
  if (!lesson) fail(`unknown lesson: ${flags.key}`);
  const steps = readFileSync(PLAYBOOK, "utf8").split("\n").filter((l) => /^[78]\. /.test(l));
  if (steps.length !== 2) fail(`${PLAYBOOK} has no steps 7 and 8`);
  const root = sourceRoot();
  return [
    "Goal: a poteto-mode run recorded one way pstack itself got in its way. You fix that one lesson and open one PR for it.",
    `Your lesson:\n${JSON.stringify(lesson, null, 2)}`,
    `Your branch: lesson/${flags.key}`,
    root ? `Source checkout: ${root}` : "Source checkout: none found. Set PSTACK_SOURCE to one, or report that you cannot fix this.",
    steps.join("\n"),
    "You open this PR yourself.",
    `Then run: node ${join(HERE, "lessons.mjs")} propose --key ${flags.key} --pr <url>`,
  ].join("\n\n");
}

const CONTEXT_MAX = 10;

// What a session start should know: pstack's own known defects, to work around. It never sends the session to
// fix them, since that session may work in an unrelated project. Prints nothing when there are none.
export function context(store) {
  const shown = readLessons(store).filter((l) => l.status !== "closed");
  if (shown.length === 0) return undefined;
  const out = [
    "Known defects in pstack itself, recorded as pstack lessons. Work around each one:",
    ...shown.slice(0, CONTEXT_MAX).map((l) => `- ${l.key} (${l.target}): ${l.summary}`),
  ];
  if (shown.length > CONTEXT_MAX) out.push(`… and ${shown.length - CONTEXT_MAX} more`);
  return out.join("\n");
}

const STEP = /lessons\.mjs["']?\s+(add|source|kickoff|propose)\b/g;

// The add, source, kickoff and propose steps this session's Bash tool ran, in order. Only a tool call counts,
// so a skill body, a prompt or a tool result that quotes a command does not.
function stepsRun(transcript) {
  const steps = [];
  for (const text of readFileSync(transcript, "utf8").split("\n")) {
    if (!text.includes("lessons.mjs")) continue;
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      continue;
    }
    if (entry?.type !== "assistant" || !Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (block?.type !== "tool_use" || block.name !== "Bash" || typeof block.input?.command !== "string") continue;
      steps.push(...[...block.input.command.matchAll(STEP)].map((m) => m[1]));
    }
  }
  return steps;
}

const INTERIM = /waiting on its own background work|stopped with background work of its own still running/;
const INSPECTING = new Set(["Bash", "Read", "Monitor", "TaskOutput", "TaskStop"]);

// True when the latest task notification of this transcript is a subagent's interim "waiting on its own background
// work" and no tool call that could inspect the awaited work, and no new prompt, came after it.
function trustsInterimWait(transcript) {
  let waiting = false;
  for (const text of readFileSync(transcript, "utf8").split("\n")) {
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (entry?.type === "user") {
      const body = typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
      if (body.includes("<task-notification>")) waiting = INTERIM.test(body);
      else if (body !== "") waiting = false;
    } else if (entry?.type === "assistant" && waiting && Array.isArray(content)) {
      if (content.some((b) => b?.type === "tool_use" && INSPECTING.has(b.name))) waiting = false;
    }
  }
  return waiting;
}

// The Stop hook. It holds the stop once when the turn ends on an interim wait notification nobody checked, and once
// when this session recorded a lesson and ran no step of its fix after.
// Every other case, a broken input included, lets the stop through.
export function stop(store, input) {
  if (process.env.PSTACK_SESSION_HOOK === "off") return undefined;
  let hook;
  try {
    hook = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (!hook || hook.stop_hook_active === true || typeof hook.transcript_path !== "string") return undefined;
  if (trustsInterimWait(hook.transcript_path)) {
    const reason =
      "The last task notification says a subagent stopped waiting on its own background work, and nothing since checked that work. " +
      "Before ending the turn, confirm the awaited process is alive and moving (CPU time, output growing) and is not a sleep or poll wait loop. " +
      "If it is stalled or a loop, stop it and give the work to a fresh subagent with the prior report and branch.";
    return JSON.stringify({ decision: "block", reason });
  }
  if (!readLessons(store).some(isDue)) return undefined;
  if (stepsRun(hook.transcript_path).at(-1) !== "add") return undefined;
  const reason =
    `This session recorded a pstack lesson and has not started its fix. Before the final reply, follow ${PLAYBOOK}, ` +
    `starting with \`node ${join(HERE, "lessons.mjs")} source\`. It works in pstack's own checkout, never in your project. ` +
    "A subagent reports the lesson to its parent instead.";
  return JSON.stringify({ decision: "block", reason });
}

function readStdin() {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// A hook never fails the session: any error prints nothing.
function quietly(read) {
  try {
    return { code: 0, out: read() };
  } catch {
    return { code: 0 };
  }
}

export function run(argv) {
  if (argv.length === 0) return { code: 2, err: USAGE };
  const { command, flags } = parseArgs(argv);
  const store = storeRoot();
  if (command === "source") {
    const root = sourceRoot();
    return root ? { code: 0, out: root } : { code: 1, err: "no pstack source checkout found; set PSTACK_SOURCE to one" };
  }
  if (command === "prune-remote") {
    const root = sourceRoot();
    if (!root) return { code: 1, err: "no pstack source checkout found; set PSTACK_SOURCE to one" };
    return pruneRemote(root, flags);
  }
  if (command === "kickoff") return { code: 0, out: kickoff(store, flags) };
  if (command === "context") return quietly(() => context(store));
  if (command === "stop") return quietly(() => stop(store, readStdin()));
  if (command === "list") {
    const lessons = readLessons(store).filter((l) => flags.all || l.status !== "closed");
    if (lessons.length === 0) return { code: 0 };
    return { code: 0, out: flags.json ? JSON.stringify(lessons, null, 2) : [...lessons.map(render), ...nextStep(lessons)].join("\n") };
  }
  const result = { add, propose, close }[command](store, flags);
  return { code: 0, out: [render(result), ...nextStep(readLessons(store))].join("\n") };
}

// node leaves argv[1] unresolved and may set it to a non-file (`node -e ... arg`).
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    const { code, out, err } = run(process.argv.slice(2));
    if (out) console.log(out);
    if (err) console.error(err);
    process.exitCode = code;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}

#!/usr/bin/env bun
// The push gate: nothing leaves this repository by accident on a tree the
// verifier has not passed. Three entry points share this file.
//
//   bun tools/verify/gate.mjs hook          a Claude Code PreToolUse hook; reads
//                                           the hook payload from stdin
//   bun tools/verify/gate.mjs pre-push      a git pre-push hook, run by
//                                           pre-commit or prek from
//                                           .pre-commit-config.yaml, or bare
//   bun tools/verify/gate.mjs install-hook writes the bare git hook, which
//                                           sees every ref of a push
//
// Both hooks build the same facts and hand them to `decide`, which owns every
// verdict. The wrappers only gather facts and print the message.
//
// The gate never reads a receipt. It reruns `verify.mjs --tier surface` on a
// clean checkout of each commit being pushed and reads the verdict line that
// run prints, so a stale, copied or hand-written file cannot open it. It
// refuses to judge while the verifier's own files have uncommitted changes.
// A push it cannot read, and a gate that crashes, block.
//
// PSTACK_VERIFY_GATE=off, set by the human in the environment Claude Code or
// git was started with, bypasses it and says so. A command's own prefix does
// not reach the hook's environment.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, PLUGIN } from "../plugin.mjs";
import { JUDGE, LANDS_WITH_PRODUCT, PRODUCT, WATCHED } from "./paths.mjs";
import { gitEnv } from "./setup.mjs";
import { judgeLine as judgeVerdict } from "./verdict.mjs";

const VERIFY = fileURLToPath(new URL("../verify.mjs", import.meta.url));
export const BYPASS_LINE = "verify gate bypassed by PSTACK_VERIFY_GATE=off";
export const VERIFIER_TIMEOUT_MS = 10 * 60_000;
const MAX_ROUNDS = 3;
// What the verifier is run from, and the files of it that decide a verdict.
const JUDGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const JUDGE_FILES = ["tools/verify.mjs", "tools/plugin.mjs", "tools/verify"];
const ZEROS = /^0+$/;

// --- What a command line does -------------------------------------------

// Splits a command into segments of words at the operators that start a new
// command, outside quotes. Quotes are removed from the words. `$(`, a
// backtick and a parenthesis start a segment too, so `echo $(git push)` is
// seen. Heredocs and expansions inside double quotes are not followed.
export function segments(command) {
  const out = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < command.length) word += command[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < command.length) {
      word = (word ?? "") + command[++i];
    } else if (/\s/.test(c) && c !== "\n") {
      endWord();
    } else if ("\n;|&()`{}".includes(c)) {
      endSegment();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSegment();
  return out;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "command", "exec", "nohup", "builtin"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
// Options of git, before the subcommand, that take their value as the next word.
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);
const GH_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

// Programs that run the rest of their line as a command. For each: the
// options that take their value as the next word, and how many plain words
// come before the command (timeout's duration).
const WRAPPERS = new Map([
  ["sudo", { values: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t", "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--role", "--type"], words: 0 }],
  ["doas", { values: ["-u", "-C"], words: 0 }],
  ["timeout", { values: ["-k", "-s", "--kill-after", "--signal"], words: 1 }],
  ["gtimeout", { values: ["-k", "-s", "--kill-after", "--signal"], words: 1 }],
  ["nice", { values: ["-n", "--adjustment"], words: 0 }],
  ["xargs", { values: ["-I", "-n", "-L", "-P", "-s", "-d", "-E", "-a", "-J", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--arg-file"], words: 0 }],
  ["setsid", { values: [], words: 0 }],
  ["caffeinate", { values: ["-t", "-w"], words: 0 }],
]);

// Drops what runs before the program: variable assignments, `env` and its
// options, shell keywords, and the wrappers above.
function program(words) {
  let at = 0;
  for (;;) {
    const word = words[at];
    if (word === undefined) return [];
    const wrapper = WRAPPERS.get(basename(word));
    if (ASSIGNMENT.test(word) || KEYWORDS.has(word)) at++;
    else if (basename(word) === "env") {
      at++;
      while (words[at] !== undefined && (words[at].startsWith("-") || ASSIGNMENT.test(words[at]))) at += words[at] === "-u" || words[at] === "-C" ? 2 : 1;
    } else if (wrapper) {
      at++;
      while (words[at]?.startsWith("-")) {
        if (words[at++] === "--") break;
        if (wrapper.values.includes(words[at - 1])) at++;
      }
      at += wrapper.words;
    } else return words.slice(at);
  }
}

// An alias that runs a push: `push`, `push --force`, or `!git push`.
const PUSH_ALIAS = /^(!\s*git\s+)?push(\s|$)/;
const PUSH_WORD = /(^|[\s!;&|(])push(\s|$|[;&|)])/;

// The command's hits in order, each with the directory it acts in: `cd x &&`
// and `git -C x` both move it. `cwd` is where the command runs.
// A hit is { kind: "push" | "pr-create", dir }, and a push also carries `args`,
// the words after `push`.
export function hitsOf(command, cwd = ".") {
  const hits = [];
  let dir = resolve(cwd);
  for (const words of segments(command)) {
    const [head, ...rest] = program(words);
    if (head === undefined) continue;
    const name = basename(head);
    if (name === "cd" && rest[0] !== undefined && rest[0] !== "-") dir = resolve(dir, rest[0]);
    else if (SHELLS.has(name)) {
      const at = rest.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
      const script = rest[at + 1] === "--" ? rest[at + 2] : rest[at + 1];
      if (at >= 0 && script !== undefined) hits.push(...hitsOf(script, dir));
    } else if (name === "eval") hits.push(...hitsOf(rest.join(" "), dir));
    else if (name === "git") {
      let at = 0;
      let where = dir;
      const aliases = new Map();
      for (; rest[at]?.startsWith("-"); at++) {
        const option = rest[at];
        if (option === "-C" && rest[at + 1] !== undefined) where = resolve(where, rest[at + 1]);
        if (option === "-c") {
          const alias = rest[at + 1]?.match(/^alias\.([^=]+)=([\s\S]*)$/);
          if (alias) aliases.set(alias[1], alias[2].trim());
        }
        if (option.startsWith("--work-tree=")) where = resolve(where, option.slice("--work-tree=".length));
        if (GIT_VALUE_OPTIONS.has(option)) at++;
      }
      const expanded = aliases.get(rest[at]);
      if (rest[at] === "push") hits.push({ kind: "push", dir: where, args: rest.slice(at + 1) });
      else if (expanded !== undefined && (PUSH_ALIAS.test(expanded) || PUSH_WORD.test(expanded))) {
        const after = expanded.replace(/^[\s\S]*?\bpush\b/, "").split(/\s+/).filter(Boolean);
        hits.push({ kind: "push", dir: where, args: [...after, ...rest.slice(at + 1)] });
      }
    } else if (name === "gh") {
      let at = 0;
      for (; rest[at]?.startsWith("-"); at++) if (GH_VALUE_OPTIONS.has(rest[at])) at++;
      const rehearsal = rest.some((word) => ["--dry-run", "--help", "-h"].includes(word));
      if (rest[at] === "pr" && ["create", "new"].includes(rest[at + 1]) && !rehearsal) hits.push({ kind: "pr-create", dir });
    }
  }
  return hits;
}

// Options of `git push` that take their value as the next word.
const PUSH_VALUE_OPTIONS = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);

// Which local refs a `git push` sends, from the words after `push`. The refs
// are what is left of each refspec's colon, `HEAD` when it names none, and
// none for a push that deletes or only rehearses. A push that sends more than
// it names (`--all`, `--mirror`, `--tags`, a pattern) cannot be judged, and
// says so in `refuse`.
export function pushPlan(args) {
  const words = [];
  let named = false;
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    if (word === "--") {
      words.push(...args.slice(at + 1));
      break;
    }
    if (word === "--dry-run" || word === "--help" || word === "--delete" || (/^-[^-]*[nhd]/.test(word) && !word.startsWith("--"))) return { refs: [] };
    if (["--all", "--mirror", "--branches", "--tags"].includes(word)) return { refuse: `\`git push ${word}\` sends more refs than it names, which the gate cannot judge. Push the branches you mean by name, as \`git push origin <branch>\`` };
    if (PUSH_VALUE_OPTIONS.has(word)) {
      at++;
      named ||= word === "--repo";
    } else if (!word.startsWith("-")) words.push(word);
  }
  if (!named) words.shift();
  const refs = [];
  for (let at = 0; at < words.length; at++) {
    const spec = (words[at] === "tag" && words[at + 1] !== undefined ? `refs/tags/${words[++at]}` : words[at]).replace(/^\+/, "");
    if (spec.startsWith(":")) continue;
    const local = spec.split(":")[0];
    if (/[*?[]/.test(local)) return { refuse: `the refspec ${spec} is a pattern, which the gate cannot judge. Push the branches you mean by name, as \`git push origin <branch>\`` };
    refs.push(local);
  }
  return { refs: words.length ? refs : ["HEAD"] };
}

// --- What the verdict says ----------------------------------------------

// The first line of a verifier run, which the gate asks to be limited to the
// surface tier, is read by verdict.mjs, the same reader the CI jobs run. A
// PASS that ran every surface check is a pass. A run of the surface tier
// alone says `PARTIAL surface 7/7 | behavior NOT RUN | round 1` once a
// behavior check exists, and that is a pass too: every surface check passed
// and the other tiers were only left out. STAND-IN, SKIPPED, FAIL, a failing
// or missing surface check, and a RECHECK of someone else's run are not.
export const judgeLine = (line) => judgeVerdict(line, "surface");

const HUMAN_BYPASS = "Only the human sets PSTACK_VERIFY_GATE=off, in the environment the session started in. Do not set it.";

export function blockMessage({ line, word, round, sha }) {
  const at = sha ? ` on ${sha.slice(0, 12)}` : "";
  if (word === "BLOCKED" || (word === "FAIL" && round >= MAX_ROUNDS)) {
    return `verify gate: BLOCKED after ${round >= MAX_ROUNDS ? round : MAX_ROUNDS} failed rounds${at}. STOP. Do not edit further and do not push. Report to the human what the verifier named and where its evidence is, and wait for their word. ${HUMAN_BYPASS}\nverifier said: ${line}`;
  }
  if (word === "DIRTY") return `verify gate: the verifier's own files have uncommitted changes (${line.slice("DIRTY ".length)}), so an edit nobody pushed would decide the verdict on ${sha?.slice(0, 12)}. Commit or discard them, then push again. ${HUMAN_BYPASS}`;
  if (word === "SKIPPED") return `verify gate: the verifier did not run${at}: ${line}. Fix: install Claude Code so \`claude\` is on PATH, then run \`bun tools/verify.mjs --tier surface\`. ${HUMAN_BYPASS}`;
  if (word === "STAND-IN") return `verify gate: the verifier ran against a stand-in CLI${at}, which proves nothing about the claude a user has. Fix: unset PSTACK_VERIFY_CLAUDE and run \`bun tools/verify.mjs --tier surface\`. ${HUMAN_BYPASS}`;
  return `verify gate: the verifier did not pass${at}${round ? ` (round ${round} of ${MAX_ROUNDS})` : ""}. Fix what it names, commit, run \`bun tools/verify.mjs --tier surface\` until its first line is one the gate accepts (PASS, or PARTIAL with surface n/n and every other tier NOT RUN or NOT BUILT), then push again. ${HUMAN_BYPASS}\nverifier said: ${line ?? "no verdict line"}`;
}

// Product and checks never change in the same pull request, so a check that
// fails a round cannot be edited in the push that ships the fix. `files` is
// what the branch changes against its merge base; the answer is one product
// file and one check file when it holds both, else null. The files the
// repository requires to land with product code are not checks here.
export function crossing(files, { product = PRODUCT, judge = JUDGE, exempt = LANDS_WITH_PRODUCT } = {}) {
  const under = (file, paths) => paths.some((path) => file === path || file.startsWith(`${path}/`));
  const code = files.find((file) => under(file, product));
  const check = files.find((file) => under(file, judge) && !exempt.includes(file));
  return code && check ? { product: code, check } : null;
}

export const splitMessage = ({ product, check }) => `verify gate: this branch changes product code (${product}) and a check (${check}) together. Product and checks never change in the same pull request, so a failing check cannot be edited in the push that fixes it. Split the pull request: land the product change on its own, and the check change in another. ${HUMAN_BYPASS}`;

// Every verdict of the gate. `hits` are the pushes or pull requests asked
// for, `env` is the environment of the process that started the session, and
// `io` gathers one fact per hit, only when it is needed: the verifier costs
// seconds, so a bypass and an unwatched push never reach it.
//   io.subject(hit)  -> { sha, inScope } or null when there is nothing to push
//   io.changes(hit)  -> what the branch changes against its merge base, or null
//   io.touches(hit)  -> does the push carry a change to a watched path
//   io.verify(hit)   -> the first line of a verifier run on the hit's commit
export async function decide({ hits, env }, io) {
  if (!hits.length) return { allow: true };
  if (env.PSTACK_VERIFY_GATE === "off") return { allow: true, message: BYPASS_LINE };
  for (const hit of hits) {
    if (hit.refuse) return { allow: false, message: `verify gate: ${hit.refuse}. ${HUMAN_BYPASS}` };
    const subject = await io.subject(hit);
    if (!subject?.inScope) continue;
    const mixed = crossing((await io.changes(hit, subject)) ?? []);
    if (mixed) return { allow: false, message: splitMessage(mixed) };
    if (!(await io.touches(hit, subject))) continue;
    const line = await io.verify(hit, subject);
    const verdict = judgeLine(line);
    if (!verdict.ok) return { allow: false, message: blockMessage({ line, ...verdict, sha: subject.sha }) };
  }
  return { allow: true };
}

// --- The facts, from git and from a verifier run -------------------------

const git = (dir, args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv(), maxBuffer: 1 << 28 });
const gitOut = (dir, args) => {
  const result = git(dir, args);
  return result.status === 0 ? result.stdout.trim() : null;
};

// A path is watched when it is one, or lies under one.
export const isWatched = (file, watched = WATCHED) => watched.some((path) => file === path || file.startsWith(`${path}/`));

export function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// What a push of `sha` carries: the commits no remote has, or no more than
// `from` has when the push says what the remote holds. Merges list their
// changes against each parent, so this errs towards more. null means it
// could not be told, which the caller reads as "touches".
function carried(dir, sha, { from, remote } = {}) {
  const not = from && !ZEROS.test(from) ? [from] : [remote ? `--remotes=${remote}` : "--remotes"];
  const result = git(dir, ["log", "-m", "--name-only", "--format=", sha, "--not", ...not]);
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : null;
}

// What a pull request carries: the branch against the default branch.
function againstBase(dir, sha) {
  for (const base of ["origin/main", "origin/master", "main", "master"]) {
    const mergeBase = gitOut(dir, ["merge-base", base, sha]);
    if (!mergeBase) continue;
    const result = git(dir, ["diff", "--name-only", `${mergeBase}..${sha}`]);
    return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : null;
  }
  return null;
}

// The verifier's own files with a change nobody committed, edited or added.
// Git's status is the comparison, and not a repository is nothing to compare.
export function judgeChanges(root = JUDGE_ROOT) {
  const status = git(root, ["status", "--porcelain", "--untracked-files=all", "--", ...JUDGE_FILES]);
  return status.status === 0 ? status.stdout.split("\n").filter(Boolean).map((line) => line.slice(3)) : [];
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

// Runs the verifier on a clean checkout of `sha`, so what is judged is the
// commit and not whatever the working tree holds. Evidence goes to the git
// directory of the repository pushed from, so failed rounds add up there.
//
// A round is a failed run on a commit that changed since the last failed one:
// the verifier counts every failed run, so a retry of the very same commit is
// given back its round, and the line says so. Nothing was edited, so nothing
// was attempted.
export function verifyCommit(dir, sha, env = process.env, judgeRoot = JUDGE_ROOT) {
  const unsettled = judgeChanges(judgeRoot);
  if (unsettled.length) return `DIRTY ${unsettled.join(", ")}`;
  const evidence = join(gitOut(dir, ["rev-parse", "--absolute-git-dir"]), "pstack-verify");
  const [rounds, last] = [join(evidence, "rounds.json"), join(evidence, "gate-last.json")];
  const retry = readJson(last)?.sha === sha;
  const before = retry && existsSync(rounds) ? readFileSync(rounds, "utf8") : null;
  const scratch = mkdtempSync(join(tmpdir(), "pstack-gate-"));
  const tree = join(scratch, "tree");
  try {
    const added = git(dir, ["worktree", "add", "--detach", "--quiet", tree, sha]);
    if (added.status !== 0) return `FAIL could not check out ${sha}: ${added.stderr.trim()}`;
    const run = spawnSync(process.execPath, [VERIFY, "--tier", "surface", "--tree", tree, "--evidence", evidence], {
      encoding: "utf8",
      env: gitEnv(env),
      timeout: VERIFIER_TIMEOUT_MS,
      maxBuffer: 1 << 28,
    });
    if (run.error) return `FAIL the verifier did not run: ${run.error.message}`;
    let first = run.stdout.split("\n")[0];
    // A crash prints on stderr and nothing on stdout.
    if (!first) return `FAIL the verifier printed no verdict: ${run.stderr.trim().split("\n")[0]}`;
    if (first.startsWith("FAIL ")) {
      if (retry) {
        if (before === null) rmSync(rounds, { force: true });
        else writeFileSync(rounds, before);
        first = first.replace(/\| round (\d+)$/, (_, n) => `| round ${Math.max(1, Number(n) - 1)}`);
      }
      mkdirSync(evidence, { recursive: true });
      writeFileSync(last, JSON.stringify({ sha }));
    } else rmSync(last, { force: true });
    return first;
  } finally {
    git(dir, ["worktree", "remove", "--force", tree]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

// The `io` the wrappers hand to `decide`. A hit knows its directory; a
// pre-push hit also knows the commit and what the remote holds.
export function gitIo(env = process.env) {
  return {
    subject(hit) {
      const sha = hit.sha ?? gitOut(hit.dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      if (!sha || ZEROS.test(sha)) return null;
      // Only a tree that holds the plugin is one this verifier judges.
      return { sha, inScope: git(hit.dir, ["cat-file", "-e", `${sha}:${PLUGIN}`]).status === 0 };
    },
    changes: (hit, { sha }) => againstBase(hit.dir, sha),
    touches(hit, { sha }) {
      const files = hit.kind === "pr-create" ? againstBase(hit.dir, sha) : carried(hit.dir, sha, hit);
      return files === null || files.some((file) => isWatched(file));
    },
    verify: (hit, { sha }) => verifyCommit(hit.dir, sha, env),
  };
}

// --- The two entry points -------------------------------------------------

// The hook payload names the command and where it runs. A directory that is
// not one (an unresolved `cd $X`) falls back to where the session is.
export function hookHits(payload) {
  if (payload?.tool_name !== "Bash") return [];
  const command = payload.tool_input?.command;
  if (typeof command !== "string") return [];
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  return hitsOf(command, cwd).flatMap((found) => {
    const hit = { ...found, dir: isDirectory(found.dir) ? found.dir : cwd };
    return hit.kind === "push" ? pushedCommits(hit) : [hit];
  });
}

// A push is judged on each commit it sends, which its refspecs name and HEAD
// does not have to be. A ref that does not resolve is one git itself refuses.
function pushedCommits({ dir, args }) {
  const plan = pushPlan(args ?? []);
  if (plan.refuse) return [{ kind: "push", dir, refuse: plan.refuse }];
  const shas = new Set(plan.refs.map((ref) => gitOut(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).filter(Boolean));
  return [...shas].map((sha) => ({ kind: "push", dir, sha }));
}

// pre-commit and prek do not forward git's stdin: they read it and export one
// ref pair, or none when the push starts at a root commit. Neither is the whole
// push, so a hook run by them is trusted for the pair it names and refuses
// when it names none. A bare git hook, which `install-hook` writes, gets every
// ref on stdin.
export function prePushHits(env, stdin, cwd = process.cwd(), remote = env.PRE_COMMIT_REMOTE_NAME) {
  const lines = stdin
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 4)
    .map(([, sha, , from]) => ({ sha, from }));
  const named = env.PRE_COMMIT_TO_REF ? [{ sha: env.PRE_COMMIT_TO_REF, from: env.PRE_COMMIT_FROM_REF }] : [];
  const refs = lines.length ? lines : named;
  if (!refs.length && env.PRE_COMMIT_REMOTE_NAME) return [{ kind: "push", dir: cwd, refuse: `pre-commit did not say which commits are pushed (a push that starts at a root commit, or a new remote), so the gate cannot judge it. Run \`bun tools/verify/gate.mjs install-hook\` once in this clone, which installs a git hook that sees the whole push, then push again` }];
  return refs.filter((ref) => !ZEROS.test(ref.sha)).map((ref) => ({ kind: "push", dir: cwd, remote, ...ref }));
}

// --- install-hook ---------------------------------------------------------

const HOOK_MARK = "pstack verify gate";
const GATE_FILE = fileURLToPath(import.meta.url);
const GENERATED = /File generated by (pre-commit|prek)/;
const NOTICE = "verify gate: this hook sees one ref of a push. Run `bun tools/verify/gate.mjs install-hook` once in this clone so a push of several refs is judged whole.";

// A hook script that runs the gate with git's own stdin. pre-commit and prek
// run `pre-push.legacy` before their own hooks and hand it that stdin, so it
// sits beside theirs, and it does not matter which was installed first.
export function installHook(dir = process.cwd()) {
  const hooks = gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  if (!hooks) return { ok: false, message: `verify gate: ${dir} is not a git repository` };
  const body = `#!/bin/sh\n# ${HOOK_MARK}: written by \`bun tools/verify/gate.mjs install-hook\`\nexec "${process.execPath}" "${GATE_FILE}" pre-push "$@"\n`;
  const target = join(hooks, "pre-push");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
  const write = (file) => {
    mkdirSync(hooks, { recursive: true });
    writeFileSync(file, body, { mode: 0o755 });
    return { ok: true, message: `verify gate: installed ${file}` };
  };
  if (existing === null || existing.includes(HOOK_MARK)) return write(target);
  const legacy = join(hooks, "pre-push.legacy");
  const taken = existsSync(legacy) && !readFileSync(legacy, "utf8").includes(HOOK_MARK);
  if (GENERATED.test(existing) && !taken) return write(legacy);
  return { ok: false, message: `verify gate: ${taken ? legacy : target} is somebody else's hook, so it was left as it is. Add \`bun tools/verify/gate.mjs pre-push "$@"\`, with git's stdin, to it by hand` };
}

// Whether the bare hook runs beside pre-commit's.
const hasBareHook = (dir) => {
  const hooks = gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  return Boolean(hooks) && ["pre-push.legacy", "pre-push"].some((name) => existsSync(join(hooks, name)) && readFileSync(join(hooks, name), "utf8").includes(HOOK_MARK));
};

// One line to the agent and the person from a hook that allows the call. Claude
// Code never shows the agent stderr from a hook that exits 0.
export const allowNote = (message) => JSON.stringify({ systemMessage: message, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: message } });

async function main(argv, env, stdin) {
  const entry = argv[0];
  if (entry === "install-hook") {
    const { ok, message } = installHook();
    (ok ? console.log : console.error)(message);
    return ok ? 0 : 1;
  }
  if (!["hook", "pre-push"].includes(entry)) {
    console.error("usage: bun tools/verify/gate.mjs hook|pre-push|install-hook");
    return 2;
  }
  const blocked = entry === "hook" ? 2 : 1;
  let hits;
  if (entry === "hook") {
    try {
      hits = hookHits(JSON.parse(stdin));
    } catch {
      // The shell filter only hands over a payload that looks like a push.
      console.error(`verify gate: could not read the hook payload, so the command is refused. ${HUMAN_BYPASS}`);
      return blocked;
    }
  } else {
    hits = prePushHits(env, stdin, process.cwd(), argv[1] || env.PRE_COMMIT_REMOTE_NAME);
    if (env.PRE_COMMIT_REMOTE_NAME && env.PSTACK_VERIFY_GATE !== "off" && !hasBareHook(process.cwd())) console.error(NOTICE);
  }
  const verdict = await decide({ hits, env }, gitIo(env));
  if (verdict.allow && verdict.message && entry === "hook") console.log(allowNote(verdict.message));
  else if (verdict.message) console.error(verdict.message);
  return verdict.allow ? 0 : blocked;
}

// A gate that throws must not let the push through: Claude Code runs the tool
// when a PreToolUse hook exits with anything but 0 or 2, and git stops a push
// on any nonzero exit.
async function guarded(argv, env, stdin) {
  try {
    return await main(argv, env, stdin);
  } catch (error) {
    console.error(`verify gate: the gate crashed, so the push is refused: ${error?.message ?? error}. ${HUMAN_BYPASS}`);
    return argv[0] === "pre-push" ? 1 : 2;
  }
}

if (isMain(import.meta.url)) {
  // A terminal has no stdin to read: git and pre-commit pipe or close it.
  const stdin = process.stdin.isTTY || process.argv[2] === "install-hook" ? "" : readFileSync(0, "utf8");
  process.exit(await guarded(process.argv.slice(2), process.env, stdin));
}

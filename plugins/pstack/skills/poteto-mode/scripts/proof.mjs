#!/usr/bin/env node
// Puts a picture of a change working into a pull request's body.
//
//   proof.mjs term --in <transcript file> --out <file.svg> [--title <text>]
//   proof.mjs attach --pr <https PR url> [--task <task>] [--dir <folder>] --media <path> --caption <text> [--media <path> --caption <text>]...
//   proof.mjs prune --repo <owner/repo> --task <task>
//
// `term` draws a saved terminal transcript as an SVG terminal window. It runs
// no command itself.
//
// `attach` publishes each medium to the orphan branch `pr-assets/<task>` of the
// PR's head repository, at `<hash12>-<basename>`, then writes the block between `<!-- pstack-proof -->` and `<!-- /pstack-proof -->` in the PR
// body with `blob/...?raw=true` links to exactly the media of this call. A rerun replaces the block, so pass the full set each time and a picture left out drops from the body. `--task` defaults to the PR's head branch;
// every PR of one task passes the same task and shares one branch. `--dir <folder>` puts the files under that folder of the branch
// (`<folder>/<hash12>-<basename>`) for a repository whose convention names one; without it they sit at the branch root. The branch is built with git plumbing in a throwaway bare repository, so
// attach runs from any folder and no checkout's working tree, index, HEAD or objects are touched. Files are only ever added, and a push that
// loses a race is rebuilt on the new tip, three tries at most.
//
// `prune` deletes `pr-assets/<task>` once no open PR body in the repository
// links into it. Like attach, it runs from any folder. It keeps the branch and exits 1 naming the open PRs
// otherwise, and exits 0 when the branch is already gone.
// The body of a merged or closed PR is a lasting record, so before the delete
// prune pins the branch's commit at `refs/pr-assets/<task>/<commit>`, which no
// branch list or default fetch shows, and points those bodies' links at that
// commit. It keeps the branch and exits 1 when a body still names the branch
// after that, such as one whose link has a form attach does not write.
//
// Test seam: PSTACK_PROOF_WEB_BASE replaces `https://github.com` in the final
// URL check only, and makes its retries skip the wait. The body keeps the real
// github.com URLs.
//
// After the write, attach reads the body again after a short settle. A bot that
// rewrites the body from an earlier copy can drop the block or put an earlier one back,
// so the block of this call is written again, at most SETTLE_TRIES times, and a block
// still not in place exits 1.
// The settle wait is skipped under PSTACK_PROOF_WEB_BASE.
//
// A private repository answers 404 to a request with no login, so a URL that
// does not answer 200 is looked up once more through `gh`, which is signed in.
// A file found that way prints `auth` in place of the status.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const USAGE = `usage:
  proof.mjs term --in <transcript file> --out <file.svg> [--title <text>]
  proof.mjs attach --pr <https PR url> [--task <task>] [--dir <folder>] --media <path> --caption <text> [--media <path> --caption <text>]...
  proof.mjs prune --repo <owner/repo> --task <task>`;

const FLAGS = {
  term: { value: ["in", "out", "title"], required: ["in", "out"] },
  attach: { value: ["pr", "task", "dir", "media", "caption"], repeat: ["media", "caption"], required: ["pr"] },
  prune: { value: ["repo", "task"], required: ["repo", "task"] },
};

export const BRANCH_PREFIX = "pr-assets/";
export const proofBranch = (task) => `${BRANCH_PREFIX}${task}`;
export const START = "<!-- pstack-proof -->";
export const END = "<!-- /pstack-proof -->";
export const MAX_BYTES = 10 * 1024 * 1024;
const IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const VIDEOS = new Set([".mp4", ".mov", ".webm"]);
const TASK_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO = /^([^/\s]+)\/([^/\s]+)$/;
const PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)$/;
const PUSH_TRIES = 3;
const CHECK_TRIES = 5;
const CHECK_WAIT_MS = 2000;
const SETTLE_TRIES = 3;
const SETTLE_WAIT_MS = 3000;

class UsageError extends Error {}
class RunError extends Error {}
const usageFail = (message) => {
  throw new UsageError(message);
};
const runFail = (message) => {
  throw new RunError(message);
};

// ---- term ----

const MAX_LINES = 60;
const HEAD_LINES = 10;
const TAIL_LINES = 49;
const MAX_COLUMNS = 160;
const TAB = 8;
const FONT_SIZE = 14;
// The font stack starts with ui-monospace, whose advance is about 0.62em; a narrower
// assumed advance sized the picture too small and cut off the widest line's end.
const CHAR_W = FONT_SIZE * 0.62;
const LINE_H = 20;
const BAR_H = 36;
const PAD = 16;

export function stripAnsi(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\x1b/g, "");
}

function expandTabs(line) {
  let out = "";
  for (const ch of line) out += ch === "\t" ? " ".repeat(TAB - (out.length % TAB)) : ch;
  return out;
}

const escapeXml = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// A carriage return rewrites the line in a terminal, so the last segment shows.
export function transcriptLines(transcript) {
  const lines = stripAnsi(transcript)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.split("\r").pop())
    // eslint-disable-next-line no-control-regex
    .map((line) => expandTabs(line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")))
    .map((line) => (line.length > MAX_COLUMNS ? `${line.slice(0, MAX_COLUMNS - 1)}…` : line));
  if (lines.at(-1) === "") lines.pop();
  if (lines.length <= MAX_LINES) return lines;
  const left = lines.length - HEAD_LINES - TAIL_LINES;
  return [...lines.slice(0, HEAD_LINES), `… ${left} lines left out …`, ...lines.slice(-TAIL_LINES)];
}

export function renderTerm(transcript, title = "terminal") {
  const lines = transcriptLines(transcript);
  // eslint-disable-next-line no-control-regex
  const heading = title.replace(/[\x00-\x1f\x7f]/g, " ");
  const columns = Math.max(24, heading.length + 20, ...lines.map((line) => line.length));
  const width = Math.ceil(columns * CHAR_W + PAD * 2);
  const height = BAR_H + PAD * 2 + Math.max(lines.length, 1) * LINE_H;
  const font = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  const rows = lines
    .map((line, i) => `<text x="${PAD}" y="${BAR_H + PAD + 14 + i * LINE_H}" xml:space="preserve">${escapeXml(line)}</text>`)
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${font}" font-size="${FONT_SIZE}">
<rect width="${width}" height="${height}" rx="8" fill="#1e1e1e"/>
<rect width="${width}" height="${BAR_H}" rx="8" fill="#333333"/>
<rect y="${BAR_H - 8}" width="${width}" height="8" fill="#333333"/>
<circle cx="20" cy="${BAR_H / 2}" r="6" fill="#ff5f56"/>
<circle cx="40" cy="${BAR_H / 2}" r="6" fill="#ffbd2e"/>
<circle cx="60" cy="${BAR_H / 2}" r="6" fill="#27c93f"/>
<text x="${width / 2}" y="${BAR_H / 2 + 5}" text-anchor="middle" fill="#9a9a9a" xml:space="preserve">${escapeXml(heading)}</text>
<g fill="#d4d4d4">
${rows}
</g>
</svg>
`;
}

// ---- attach: pure parts ----

export function classifyMedia(path) {
  const ext = extname(path).toLowerCase();
  if (IMAGES.has(ext)) return "image";
  if (VIDEOS.has(ext)) return "video";
  return null;
}

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

// A task is a ref path: slash-separated segments of letters, digits, `.`, `_`
// and `-`, each starting with a letter or digit. A PR head branch such as
// `fix/EL-1-x` is one. No segment is `..`, ends in `.lock` or `.`, so the
// result is a ref name git accepts and a name that needs no URL escaping.
export function validTask(task) {
  return task.split("/").every((segment) => TASK_SEGMENT.test(segment) && !segment.includes("..") && !segment.endsWith(".lock") && !segment.endsWith("."));
}

export const proofPath = ({ dir, hash12, name }) => (dir ? `${dir}/${hash12}-${name}` : `${hash12}-${name}`);

export const proofUrl = ({ owner, repo, task, dir, hash12, name }) =>
  `https://github.com/${owner}/${repo}/blob/${proofBranch(task)}/${encodePath(proofPath({ dir, hash12, name }))}?raw=true`;

const escapeCaption = (caption) => caption.replace(/[\\[\]]/g, "\\$&");

const entryText = ({ kind, caption, url }) =>
  kind === "image"
    ? `${caption}\n\n![${escapeCaption(caption)}](${url})`
    : `[${escapeCaption(caption)}](${url}) (opens the recording)`;

export function buildBlock(entries) {
  return [START, "## Proof", "", entries.map(entryText).join("\n\n"), END].join("\n");
}

// The closing attribution a PR body must end with: one or more trailing lines
// that credit the tool, such as `🤖 Generated with ...` or `Co-Authored-By: ...`.
const ATTRIBUTION_LINE = /^(?:🤖 Generated with\b|Co-Authored-By:)/i;

function splitAttribution(body) {
  const lines = body.split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  let start = end;
  while (start > 0 && ATTRIBUTION_LINE.test(lines[start - 1])) start--;
  if (start === end) return { head: body, tail: "" };
  const offset = lines.slice(0, start).join("\n").length + (start > 0 ? 1 : 0);
  return { head: body.slice(0, offset), tail: body.slice(offset) };
}

const joinWithGap = (head, next) => {
  if (head === "") return next;
  const gap = head.endsWith("\n\n") ? "" : head.endsWith("\n") ? "\n" : "\n\n";
  return head + gap + next;
};

// A marker counts only on a line of its own, so prose that quotes one is left
// alone. The last block wins, since attach writes it below the description.
function findBlock(body) {
  const lines = (marker) => [...body.matchAll(new RegExp(`^${marker}(?=[ \\t]*\\r?$)`, "gm"))].map((m) => m.index);
  const ends = lines(END);
  for (const start of lines(START).reverse()) {
    const end = ends.find((at) => at > start);
    if (end !== undefined) return { start, end: end + END.length };
  }
  return null;
}

// Writes the block of the current call over the one in the body, so a picture the call no longer names leaves the body.
export function mergeBody(body, block) {
  const found = findBlock(body);
  if (found) return body.slice(0, found.start) + block + body.slice(found.end);
  const { head, tail } = splitAttribution(body);
  return tail === "" ? joinWithGap(body, block) : joinWithGap(joinWithGap(head, block), tail);
}

// ---- argv ----

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === undefined) usageFail(USAGE);
  const spec = FLAGS[command];
  if (!spec) usageFail(`unknown command: ${command}`);
  const flags = {};
  for (const name of spec.repeat ?? []) flags[name] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const name = arg.startsWith("--") ? arg.slice(2) : null;
    if (!name || !spec.value.includes(name)) usageFail(`unknown flag: ${arg}`);
    const value = rest[++i];
    if (value === undefined) usageFail(`${arg} needs a value`);
    if (spec.repeat?.includes(name)) flags[name].push(value);
    else flags[name] = value;
  }
  for (const name of spec.required) if (flags[name] === undefined) usageFail(`missing --${name}`);
  return { command, flags };
}

export function parseMedia({ media, caption }) {
  if (media.length === 0) usageFail("missing --media");
  if (media.length !== caption.length) usageFail("each --media needs one --caption");
  return media.map((path, i) => {
    const kind = classifyMedia(path);
    if (!kind) usageFail(`not an image or video extension: ${path}`);
    let size;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) usageFail(`not a file: ${path}`);
      size = stat.size;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      usageFail(`cannot read ${path}`);
    }
    if (size > MAX_BYTES) usageFail(`over 10 MB: ${path}`);
    const text = caption[i].replace(/\s*\n\s*/g, " ").trim();
    if (text === "") usageFail(`empty caption for ${path}`);
    if (text.includes("<!--")) usageFail(`caption holds a comment marker: ${text}`);
    const bytes = readFileSync(path);
    const hash12 = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    return { kind, caption: text, bytes, hash12, name: basename(path).replace(/^[0-9a-f]{12}-(?=.)/, "") };
  });
}

export function parseTask(task) {
  if (!validTask(task)) usageFail(`not a safe task name (letters, digits, . _ - and / between segments): ${task}`);
  return task;
}

export function parseDir(dir) {
  if (!validTask(dir)) usageFail(`not a safe folder name (letters, digits, . _ - and / between segments): ${dir}`);
  return dir;
}

export function parseRepo(repo) {
  const match = REPO.exec(repo);
  if (!match) usageFail(`not an <owner>/<repo>: ${repo}`);
  return { owner: match[1], repo: match[2] };
}

export function parsePr(url) {
  const match = PR_URL.exec(url);
  if (!match) usageFail(`not a https://github.com/<owner>/<repo>/pull/<n> URL: ${url}`);
  return { owner: match[1], repo: match[2], number: match[3] };
}

// ---- attach: git and gh ----

const run = (command, args, { input } = {}) =>
  execFileSync(command, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 });

// Git prints a hook's or the remote's runtime warnings, its own hints and a generic
// "failed to push" line around the real reason, so skip those and report what is left.
const NOISE = [/^\(node[:)]/, /^\(Use `node /, /^warning:/i, /^hint:/, /^To /, /^error: failed to push some refs/];

const firstLine = (error) => {
  const lines = String(error.stderr || error.message || error)
    .split("\n")
    .map((line) => line.replace(/^remote:\s*/, "").trim())
    .filter(Boolean);
  return lines.find((line) => !NOISE.some((pattern) => pattern.test(line))) ?? lines.at(-1) ?? "failed";
};

const tolerate = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

// Runs fn with a git bound to a throwaway bare repository, the object store for
// plumbing and the repository a push needs, so the caller's folder can be anything.
function withScratchGit(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pstack-proof-"));
  try {
    run("git", ["init", "--bare", "--quiet", dir]);
    return fn((args, options) => run("git", ["--git-dir", dir, ...args], options));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function remoteTip(url, branch) {
  const out = run("git", ["ls-remote", url, `refs/heads/${branch}`]).trim();
  return out ? out.split(/\s/)[0] : null;
}

function treeFiles(git, commit) {
  const out = git(["ls-tree", "-r", "-z", commit]);
  return new Map(out.split("\0").filter(Boolean).map((record) => {
    const [meta, path] = record.split("\t");
    return [path, meta.split(" ")[2]];
  }));
}

function writeTree(git, files) {
  const dirs = new Map();
  const lines = [];
  for (const [path, sha] of files) {
    const slash = path.indexOf("/");
    if (slash === -1) lines.push(`100644 blob ${sha}\t${path}`);
    else {
      const dir = path.slice(0, slash);
      if (!dirs.has(dir)) dirs.set(dir, new Map());
      dirs.get(dir).set(path.slice(slash + 1), sha);
    }
  }
  for (const [dir, inner] of dirs) lines.push(`040000 tree ${writeTree(git, inner)}\t${dir}`);
  return git(["mktree", "-z"], { input: lines.map((line) => `${line}\0`).join("") }).trim();
}

// Adds each medium the tip lacks and pushes one commit on top of the tip.
// Returns nothing to say when the tip already holds every file.
function publish(git, url, branch, files) {
  let lastError = "";
  for (let attempt = 0; attempt < PUSH_TRIES; attempt++) {
    const tip = remoteTip(url, branch);
    let existing = new Map();
    if (tip) {
      git(["fetch", "--quiet", url, `refs/heads/${branch}`]);
      existing = treeFiles(git, "FETCH_HEAD");
    }
    const added = files.filter((file) => !existing.has(file.path));
    if (added.length === 0) return;
    const next = new Map(existing);
    for (const file of added) next.set(file.path, git(["hash-object", "-w", "--stdin"], { input: file.bytes }).trim());
    const tree = writeTree(git, next);
    const commit = git([
      "-c", "user.name=pstack proof", "-c", "user.email=pstack-proof@users.noreply.github.com",
      "commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", `Add proof to ${branch}`,
    ]).trim();
    try {
      git(["push", "--quiet", "--no-verify", url, `${commit}:refs/heads/${branch}`]);
      return;
    } catch (error) {
      lastError = firstLine(error);
      if (tolerate(() => remoteTip(url, branch)) === tip) runFail(`push to ${branch} failed: ${lastError}`);
    }
  }
  runFail(`push to ${branch} lost the race ${PUSH_TRIES} times: ${lastError}`);
}

async function status(url, base) {
  const target = base ? url.replace("https://github.com", base) : url;
  let code = 0;
  for (let attempt = 0; attempt < CHECK_TRIES && code !== 200; attempt++) {
    if (attempt > 0 && !base) await new Promise((done) => setTimeout(done, CHECK_WAIT_MS));
    try {
      const response = await fetch(target, { redirect: "follow" });
      await response.body?.cancel();
      code = response.status;
    } catch {
      code = 0;
    }
  }
  return code;
}

const onBranch = ({ owner, repo }, branch, path) =>
  tolerate(() => run("gh", ["api", `repos/${owner}/${repo}/contents/${encodePath(path)}?ref=${branch}`, "--jq", ".sha"]).trim()) ? true : false;

function writePrBody({ owner, repo, number }, body) {
  try {
    run("gh", ["api", "--method", "PATCH", `repos/${owner}/${repo}/pulls/${number}`, "--input", "-"], { input: JSON.stringify({ body }) });
  } catch (error) {
    runFail(`gh could not write the body of https://github.com/${owner}/${repo}/pull/${number}: ${firstLine(error)}`);
  }
}

const finalBody = async (pr) => tolerate(() => JSON.parse(run("gh", ["pr", "view", pr, "--json", "body"])).body ?? "") ?? "";

async function attach(flags) {
  const pr = parsePr(flags.pr);
  const media = parseMedia(flags);
  if (flags.task !== undefined) parseTask(flags.task);
  if (flags.dir !== undefined) parseDir(flags.dir);

  const view = tolerate(() => JSON.parse(run("gh", ["pr", "view", flags.pr, "--json", "headRefName,headRepository,headRepositoryOwner,body"])));
  if (!view) runFail(`gh could not read ${flags.pr}`);
  if (!view.headRepository || !view.headRepositoryOwner) runFail(`the head repository of ${flags.pr} is gone`);
  const head = { owner: view.headRepositoryOwner.login, repo: view.headRepository.name };
  const task = flags.task ?? view.headRefName;
  if (!validTask(task)) runFail(`the head branch ${task} is not a safe task name, pass --task`);
  const branch = proofBranch(task);
  const files = media.map((m) => ({ ...m, path: proofPath({ dir: flags.dir, ...m }) }));
  const entries = media.map((m) => ({ kind: m.kind, caption: m.caption, url: proofUrl({ ...head, task, dir: flags.dir, hash12: m.hash12, name: m.name }) }));

  try {
    withScratchGit((git) => publish(git, `https://github.com/${head.owner}/${head.repo}.git`, branch, files));
  } catch (error) {
    if (error instanceof RunError) throw error;
    runFail(`push to ${branch} failed: ${firstLine(error)}`);
  }

  const merged = mergeBody(view.body ?? "", buildBlock(entries));
  if (merged !== (view.body ?? "")) writePrBody(pr, merged);

  const base = process.env.PSTACK_PROOF_WEB_BASE;
  let rewrites = 0;
  for (let settle = 0; ; settle++) {
    if (!base) await new Promise((done) => setTimeout(done, SETTLE_WAIT_MS));
    const fresh = tolerate(() => JSON.parse(run("gh", ["pr", "view", flags.pr, "--json", "body"])).body ?? "");
    if (fresh === null) runFail(`gh could not read the body of ${flags.pr} again`);
    const repaired = mergeBody(fresh, buildBlock(entries));
    if (repaired === fresh) break;
    if (settle === SETTLE_TRIES) runFail(`the proof block of ${flags.pr} was dropped by a concurrent body edit ${SETTLE_TRIES} times`);
    writePrBody(pr, repaired);
    rewrites++;
  }

  const lines = [];
  const bad = [];
  for (const [i, { url }] of entries.entries()) {
    const code = await status(url, base);
    const signedIn = code !== 200 && onBranch(head, branch, files[i].path);
    lines.push(`${signedIn ? "auth" : code}  ${url}`);
    if (code !== 200 && !signedIn) bad.push(url);
  }
  if (rewrites) lines.push(`body: proof block re-applied ${rewrites} time(s) after a concurrent body edit, ${(await finalBody(flags.pr)).split(START).length - 1} marker(s) now`);
  return { code: bad.length ? 1 : 0, out: lines.join("\n"), err: bad.length ? `did not answer 200: ${bad.join(" ")}` : undefined };
}

function prune(flags) {
  const task = parseTask(flags.task);
  const { owner, repo } = parseRepo(flags.repo);
  const branch = proofBranch(task);
  const url = `https://github.com/${owner}/${repo}.git`;
  let tip;
  try {
    tip = remoteTip(url, branch);
  } catch (error) {
    runFail(`could not read ${branch} on ${flags.repo}: ${firstLine(error)}`);
  }
  if (!tip) return { code: 0, out: `${branch} is not on ${flags.repo}` };
  const linking = () => {
    try {
      const all = JSON.parse(run("gh", ["pr", "list", "--repo", flags.repo, "--state", "all", "--limit", "1000000", "--json", "number,body,state"]));
      return all.filter((pr) => (pr.body ?? "").includes(`${branch}/`));
    } catch (error) {
      runFail(`gh could not list the PRs of ${flags.repo}: ${firstLine(error)}`);
    }
  };
  const kept = (why, prs) => ({ code: 1, err: `kept ${branch}, ${why}: ${prs.map((pr) => `#${pr.number}`).join(" ")}` });
  const links = linking();
  const open = links.filter((pr) => pr.state === "OPEN");
  if (open.length) return kept("open PRs still link to it", open);
  if (links.length) {
    const blob = `https://github.com/${owner}/${repo}/blob/`;
    const moved = links.map((pr) => ({ ...pr, body: pr.body.replaceAll(`${blob}${branch}/`, `${blob}${tip}/`) }));
    const stuck = moved.filter((pr) => pr.body.includes(`${branch}/`));
    if (stuck.length) return kept("cannot move every mention of it in these PRs to a commit link", stuck);
    try {
      withScratchGit((git) => {
        git(["fetch", "--quiet", url, `refs/heads/${branch}`]);
        git(["push", "--quiet", "--no-verify", url, `${tip}:refs/${branch}/${tip}`]);
      });
    } catch (error) {
      runFail(`kept ${branch}, could not pin its commit: ${firstLine(error)}`);
    }
    for (const { number, body } of moved) writePrBody({ owner, repo, number }, body);
    const left = linking();
    if (left.length) return kept("PRs link to it again after their links were moved", left);
  }
  try {
    withScratchGit((git) => git(["push", "--quiet", "--no-verify", url, "--delete", `refs/heads/${branch}`]));
  } catch (error) {
    if (tolerate(() => remoteTip(url, branch)) === null) return { code: 0, out: `${branch} is not on ${flags.repo}` };
    runFail(`could not delete ${branch}: ${firstLine(error)}`);
  }
  const pinned = links.length ? `, its pictures in ${links.map((pr) => `#${pr.number}`).join(" ")} now load from refs/${branch}/${tip}` : "";
  return { code: 0, out: `deleted ${branch} on ${flags.repo}${pinned}` };
}

function term(flags) {
  let transcript;
  try {
    transcript = readFileSync(flags.in, "utf8");
  } catch {
    usageFail(`cannot read ${flags.in}`);
  }
  writeFileSync(flags.out, renderTerm(transcript, flags.title));
  return { code: 0 };
}

export async function main(argv) {
  const { command, flags } = parseArgs(argv);
  if (command === "term") return term(flags);
  return command === "prune" ? prune(flags) : attach(flags);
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
    const { code, out, err } = await main(process.argv.slice(2));
    if (out) console.log(out);
    if (err) console.error(err);
    process.exitCode = code;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      process.exitCode = 2;
    } else if (error instanceof RunError) {
      console.error(error.message);
      process.exitCode = 1;
    } else throw error;
  }
}

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildBlock, mergeBody } from "../plugins/pstack/skills/poteto-mode/scripts/proof.mjs";

const repoRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const poteto = join(repoRoot, "plugins/pstack/skills/poteto-mode");
const script = join(poteto, "scripts/proof.mjs");

const PR = "https://github.com/octo/repo/pull/7";
const HEAD_URL = "https://github.com/octo/repo.git";
const START = "<!-- pstack-proof -->";
const END = "<!-- /pstack-proof -->";

// A stand-in for gh. It serves the PR from pr.json, applies a body written
// through `gh api ... --input -` back into pr.json like GitHub does, and logs
// every call so a test can see that a usage error reached no one.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(args) + "\\n");
const file = path.join(dir, "pr.json");
const pr = JSON.parse(fs.readFileSync(file, "utf8"));
if (args[0] === "pr" && args[1] === "view") {
  process.stdout.write(JSON.stringify({
    headRefName: pr.headRefName,
    headRepository: { name: pr.repo },
    headRepositoryOwner: { login: pr.owner },
    body: pr.body,
  }));
} else if (args[0] === "pr" && args[1] === "list") {
  const listed = (pr.open ?? []).map((item) => ({ state: "OPEN", ...item }));
  if (args[args.indexOf("--state") + 1] === "all") listed.push(...(pr.finished ?? []));
  process.stdout.write(JSON.stringify(listed));
} else if (args[0] === "api" && args[1].includes("/contents/")) {
  if (!pr.private) process.exit(1);
  process.stdout.write("0123abc\\n");
} else if (args[0] === "api") {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  fs.appendFileSync(path.join(dir, "writes.log"), JSON.stringify(input.body) + "\\n");
  const finished = (pr.finished ?? []).find((item) => args.some((arg) => arg.endsWith("/pulls/" + item.number)));
  if (finished) {
    if (!pr.frozen) finished.body = input.body;
    fs.writeFileSync(file, JSON.stringify(pr));
    process.exit(0);
  }
  const before = pr.body;
  pr.body = input.body;
  if (pr.clobber > 0) {
    pr.clobber--;
    pr.body = before + "\\nlinked by a bot";
  }
  fs.writeFileSync(file, JSON.stringify(pr));
} else {
  process.exit(1);
}
`;

let forcedStatus = 0;
let remoteDir = "";
let server;
let webBase = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (forcedStatus) return new Response("", { status: forcedStatus });
      const match = /^\/octo\/repo\/blob\/((?:pr-assets|[0-9a-f]{40})\/.*)$/.exec(new URL(request.url).pathname);
      if (!match || !remoteDir) return new Response("", { status: 404 });
      const rest = decodeURIComponent(match[1]);
      for (let cut = rest.lastIndexOf("/"); cut > 0; cut = rest.lastIndexOf("/", cut - 1)) {
        const shown = spawnSync("git", ["--git-dir", remoteDir, "show", `${rest.slice(0, cut)}:${rest.slice(cut + 1)}`]);
        if (shown.status === 0) return new Response(shown.stdout);
      }
      return new Response("", { status: 404 });
    },
  });
  webBase = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

let scratch;
let ctx;

const sh = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const bare = (...args) => sh(ctx.remote, ...args);

function setup(headBranch, body) {
  const dir = mkdtempSync(join(tmpdir(), "pstack-proof-"));
  const remote = join(dir, "remote.git");
  const checkout = join(dir, "checkout");
  const ghDir = join(dir, "gh");
  const bin = join(dir, "bin");
  for (const path of [checkout, ghDir, bin]) mkdirSync(path);
  sh(dir, "init", "--bare", "--quiet", remote);
  sh(checkout, "init", "--quiet", "-b", "main");
  sh(checkout, "config", "user.name", "Test");
  sh(checkout, "config", "user.email", "test@example.com");
  writeFileSync(join(checkout, "tracked.txt"), "one\n");
  sh(checkout, "add", "tracked.txt");
  sh(checkout, "commit", "--quiet", "-m", "base");
  writeFileSync(join(checkout, "tracked.txt"), "two\n");
  writeFileSync(join(checkout, "untracked.txt"), "loose\n");
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(ghDir, "pr.json"), JSON.stringify({ headRefName: headBranch, owner: "octo", repo: "repo", body }));
  const media = join(dir, "media");
  mkdirSync(media);
  const files = {
    png: join(media, "shot.png"),
    mp4: join(media, "clip.mp4"),
    svg: join(media, "term.svg"),
    spaced: join(media, "my shot.png"),
  };
  writeFileSync(files.png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  writeFileSync(files.mp4, Buffer.from("not really a video, but bytes are bytes"));
  writeFileSync(files.svg, "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(files.spaced, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]));
  remoteDir = remote;
  return { dir, remote, checkout, ghDir, bin, files };
}

const hash12 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 12);

function proof(args, { cwd, env = {} } = {}) {
  return new Promise((done) => {
    const child = spawn("node", [script, ...args], {
      cwd: cwd ?? ctx.checkout,
      env: {
        PATH: `${ctx.bin}:${process.env.PATH}`,
        HOME: ctx.dir,
        FAKE_GH_DIR: ctx.ghDir,
        PSTACK_PROOF_WEB_BASE: webBase,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${ctx.remote}.insteadOf`,
        GIT_CONFIG_VALUE_0: HEAD_URL,
        ...env,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => done({ code, out: out.trimEnd(), err: err.trimEnd() }));
  });
}

const attachArgs = (...pairs) => ["attach", "--pr", PR, ...pairs.flatMap(([media, caption]) => ["--media", media, "--caption", caption])];
const recordedBody = () => JSON.parse(readFileSync(join(ctx.ghDir, "pr.json"), "utf8")).body;
const writes = () => (existsSync(join(ctx.ghDir, "writes.log")) ? readFileSync(join(ctx.ghDir, "writes.log"), "utf8").trim().split("\n") : []);
const ghCalls = () => (existsSync(join(ctx.ghDir, "calls.log")) ? readFileSync(join(ctx.ghDir, "calls.log"), "utf8").trim().split("\n") : []);
const tipOf = (branch) => {
  const result = spawnSync("git", ["--git-dir", ctx.remote, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
};
const BR = "pr-assets/feat/shot";
const tip = (branch = BR) => tipOf(branch);
const branchFiles = (branch = BR) => (tip(branch) ? bare("ls-tree", "-r", "--name-only", branch).split("\n") : []);
const fileOnBranch = (path, branch = BR) => spawnSync("git", ["--git-dir", ctx.remote, "show", `${branch}:${path}`]).stdout;
const blockOf = (body) => body.slice(body.indexOf(START), body.indexOf(END) + END.length);
const url = (task, path, name) => `https://github.com/octo/repo/blob/pr-assets/${task}/${hash12(path)}-${name}?raw=true`;

beforeEach(() => {
  forcedStatus = 0;
  ctx = setup("feat/shot", "Intro line\n\n## Why\nbecause\n");
});
afterEach(() => {
  rmSync(ctx.dir, { recursive: true, force: true });
  remoteDir = "";
});

describe("attach", () => {
  test("publishes each file to pr-assets/<head-branch> at <hash12>-<basename> and appends one block, entries in order", async () => {
    const { png, mp4 } = ctx.files;
    const result = await proof(attachArgs([png, "Shot of the change"], [mp4, "Walkthrough"]));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const pngUrl = url("feat/shot", png, "shot.png");
    const mp4Url = url("feat/shot", mp4, "clip.mp4");
    expect(result.out.split("\n")).toEqual([`200  ${pngUrl}`, `200  ${mp4Url}`]);

    expect(branchFiles().sort()).toEqual([`${hash12(png)}-shot.png`, `${hash12(mp4)}-clip.mp4`].sort());
    expect(fileOnBranch(`${hash12(png)}-shot.png`).equals(readFileSync(png))).toBe(true);
    expect(fileOnBranch(`${hash12(mp4)}-clip.mp4`).equals(readFileSync(mp4))).toBe(true);
    expect(bare("rev-list", "--max-parents=0", BR)).toBe(tip());
    expect(tipOf("pr-proof")).toBe("");

    const body = recordedBody();
    expect(body.startsWith("Intro line\n\n## Why\nbecause\n\n")).toBe(true);
    expect(body.split(START)).toHaveLength(2);
    expect(body.split(END)).toHaveLength(2);
    expect(body.endsWith(END)).toBe(true);
    const block = blockOf(body);
    expect(block.split("\n").slice(0, 2)).toEqual([START, "## Proof"]);
    const image = `Shot of the change\n\n![Shot of the change](${pngUrl})`;
    const video = `[Walkthrough](${mp4Url})`;
    expect(block).toContain(image);
    expect(block).toContain(video);
    expect(block).not.toContain(`![Walkthrough]`);
    expect(block.indexOf(image)).toBeLessThan(block.indexOf(video));
    expect(block.slice(block.indexOf(video))).toMatch(/opens the recording/);
  });

  test("a bot that rewrites the body from its earlier copy right after the write gets the block written again, once, and the output says so", async () => {
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), clobber: 1 }));
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(writes()).toHaveLength(2);
    const body = recordedBody();
    expect(body.split(START)).toHaveLength(2);
    expect(body).toContain("linked by a bot");
    expect(result.out.split("\n").at(-1)).toBe("body: proof block re-applied 1 time(s) after a concurrent body edit, 1 marker(s) now");
  });

  test("a body that loses the block every time exits 1 after three more writes", async () => {
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), clobber: 99 }));
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.code).toBe(1);
    expect(result.err).toContain("concurrent body edit");
    expect(writes()).toHaveLength(4);
  });

  test("a bot that puts the earlier block back after a second attach gets the current set written again", async () => {
    expect((await proof(attachArgs([ctx.files.png, "First"]))).code).toBe(0);
    const first = recordedBody();
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: first, clobber: 1 }));

    const result = await proof(attachArgs([ctx.files.svg, "Second"]));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const block = blockOf(recordedBody());
    expect(block).not.toContain(`![First]`);
    expect(block).toContain(`![Second](${url("feat/shot", ctx.files.svg, "term.svg")})`);
    expect(result.out.split("\n").at(-1)).toBe("body: proof block re-applied 1 time(s) after a concurrent body edit, 1 marker(s) now");
  });

  test("a second identical run adds no commit and leaves the body as it was", async () => {
    const args = attachArgs([ctx.files.png, "Shot"], [ctx.files.mp4, "Clip"]);
    expect((await proof(args)).code).toBe(0);
    const firstTip = tip();
    const firstBody = recordedBody();
    const again = await proof(args);
    expect(again.code).toBe(0);
    expect(tip()).toBe(firstTip);
    expect(recordedBody()).toBe(firstBody);
    expect(bare("rev-list", "--count", BR)).toBe("1");
  });

  test("a different set replaces the block in place, drops the picture it no longer names, and keeps every file on the branch", async () => {
    expect((await proof(attachArgs([ctx.files.png, "First"]))).code).toBe(0);
    const first = recordedBody();
    const before = "Before the block\n\n";
    const after = "\n\nAfter the block\nwith two lines\n";
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: before + blockOf(first) + after }));

    const result = await proof(attachArgs([ctx.files.svg, "Second"]));
    expect(result.code).toBe(0);
    const body = recordedBody();
    expect(body.startsWith(before + START)).toBe(true);
    expect(body.endsWith(END + after)).toBe(true);
    expect(body.split(START)).toHaveLength(2);
    expect(blockOf(body)).toContain(`![Second](${url("feat/shot", ctx.files.svg, "term.svg")})`);
    expect(blockOf(body)).not.toContain(`![First]`);
    expect(branchFiles().sort()).toEqual([`${hash12(ctx.files.png)}-shot.png`, `${hash12(ctx.files.svg)}-term.svg`].sort());
    expect(bare("rev-list", "--count", BR)).toBe("2");
  });

  test("a rerun with the full set rewrites the block to exactly that set, in call order, and a repeat adds nothing", async () => {
    expect((await proof(attachArgs([ctx.files.png, "First"]))).code).toBe(0);
    const firstUrl = url("feat/shot", ctx.files.png, "shot.png");
    const secondUrl = url("feat/shot", ctx.files.svg, "term.svg");
    const first = recordedBody();
    const after = "\n\nAfter the block\n";
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: first + after }));

    expect((await proof(attachArgs([ctx.files.svg, "Second"], [ctx.files.png, "First"]))).code).toBe(0);
    const body = recordedBody();
    expect(body.split(START)).toHaveLength(2);
    expect(body.split(END)).toHaveLength(2);
    expect(body.endsWith(END + after)).toBe(true);
    const block = blockOf(body);
    const one = `First\n\n![First](${firstUrl})`;
    const two = `Second\n\n![Second](${secondUrl})`;
    expect(block.split(one)).toHaveLength(2);
    expect(block.split(two)).toHaveLength(2);
    expect(block.indexOf(two)).toBeLessThan(block.indexOf(one));

    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body }));
    expect((await proof(attachArgs([ctx.files.svg, "Second"], [ctx.files.png, "First"]))).code).toBe(0);
    expect(recordedBody()).toBe(body);
  });

  test("a rerun that names only the new picture leaves the superseded one out of the block", async () => {
    expect((await proof(attachArgs([ctx.files.png, "Old render"], [ctx.files.mp4, "Walkthrough"]))).code).toBe(0);
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: recordedBody() }));

    expect((await proof(attachArgs([ctx.files.svg, "New render"], [ctx.files.mp4, "Walkthrough"]))).code).toBe(0);
    const body = recordedBody();
    const block = blockOf(body);
    expect(body.split(START)).toHaveLength(2);
    expect(block).not.toContain("Old render");
    expect(block).not.toContain(url("feat/shot", ctx.files.png, "shot.png"));
    expect(block).toContain(`![New render](${url("feat/shot", ctx.files.svg, "term.svg")})`);
    expect(block).toContain(`[Walkthrough](${url("feat/shot", ctx.files.mp4, "clip.mp4")})`);
    expect(branchFiles()).toContain(`${hash12(ctx.files.png)}-shot.png`);
  });

  test("a body that quotes the markers in prose keeps everything around the block", () => {
    const quoted = "The `<!-- pstack-proof -->` block ends at `<!-- /pstack-proof -->`.\r\nIt starts at <!-- pstack-proof -->\n\n## Verification\n\nkeep me";
    const first = mergeBody(quoted, buildBlock([]));
    expect(first).toStartWith(quoted);
    expect(mergeBody(first, buildBlock([]))).toBe(first);
    const edited = first.replaceAll("\n", "\r\n");
    expect(mergeBody(edited, "new")).toBe(edited.slice(0, edited.lastIndexOf("<!-- pstack-proof -->")) + "new");
  });

  test("an empty body gets the block alone, and the gap before an appended block is one blank line", async () => {
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: "No trailing newline" }));
    expect((await proof(attachArgs([ctx.files.png, "Shot"]))).code).toBe(0);
    expect(recordedBody().startsWith(`No trailing newline\n\n${START}`)).toBe(true);
  });

  test("a body that ends in an attribution line keeps it last, and a second run leaves the body as it was", async () => {
    const attribution = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
    const original = `## Why\n\nBecause.\n\n${attribution}\n`;
    writeFileSync(join(ctx.ghDir, "pr.json"), JSON.stringify({ headRefName: "feat/shot", owner: "octo", repo: "repo", body: original }));
    const args = attachArgs([ctx.files.png, "Shot"]);
    expect((await proof(args)).code).toBe(0);
    const first = recordedBody();
    expect(first.startsWith(`## Why\n\nBecause.\n\n${START}`)).toBe(true);
    expect(first.trimEnd().endsWith(attribution)).toBe(true);
    expect(first.split(START)).toHaveLength(2);
    expect((await proof(args)).code).toBe(0);
    expect(recordedBody()).toBe(first);
  });

  test("a head branch with a slash gives a nested ref pr-assets/fix/thing and its URL keeps the slash", async () => {
    rmSync(ctx.dir, { recursive: true, force: true });
    ctx = setup("fix/thing", "Body\n");
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.code).toBe(0);
    const path = `${hash12(ctx.files.png)}-shot.png`;
    expect(branchFiles("pr-assets/fix/thing")).toEqual([path]);
    expect(result.out).toBe(`200  https://github.com/octo/repo/blob/pr-assets/fix/thing/${path}?raw=true`);
  });

  test("--task overrides the head branch, and a second PR of the task reuses the branch and shares files by hash", async () => {
    const first = await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-4536"]);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    const path = `${hash12(ctx.files.png)}-shot.png`;
    expect(first.out).toBe(`200  https://github.com/octo/repo/blob/pr-assets/EL-4536/${path}?raw=true`);
    expect(branchFiles("pr-assets/EL-4536")).toEqual([path]);
    expect(tip()).toBe("");
    expect(recordedBody()).toContain(`blob/pr-assets/EL-4536/${path}?raw=true`);

    const again = await proof([...attachArgs([ctx.files.png, "Shot"], [ctx.files.svg, "Term"]), "--task", "EL-4536"]);
    expect(again.code).toBe(0);
    expect(bare("rev-list", "--count", "pr-assets/EL-4536")).toBe("2");
    expect(branchFiles("pr-assets/EL-4536").sort()).toEqual([path, `${hash12(ctx.files.svg)}-term.svg`].sort());
  });

  test("--dir puts the files under that folder of the branch and in the URL, and the default stays the branch root", async () => {
    const result = await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9", "--dir", "EL-9/media"]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const path = `EL-9/media/${hash12(ctx.files.png)}-shot.png`;
    expect(branchFiles("pr-assets/EL-9")).toEqual([path]);
    expect(fileOnBranch(path, "pr-assets/EL-9").equals(readFileSync(ctx.files.png))).toBe(true);
    expect(result.out).toBe(`200  https://github.com/octo/repo/blob/pr-assets/EL-9/${path}?raw=true`);
    expect(recordedBody()).toContain(`![Shot](https://github.com/octo/repo/blob/pr-assets/EL-9/${path}?raw=true)`);

    const again = await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9", "--dir", "EL-9/media"]);
    expect(again.code).toBe(0);
    expect(bare("rev-list", "--count", "pr-assets/EL-9")).toBe("1");

    const root = await proof([...attachArgs([ctx.files.svg, "Term"]), "--task", "EL-9"]);
    expect(root.code).toBe(0);
    expect(branchFiles("pr-assets/EL-9")).toContain(`${hash12(ctx.files.svg)}-term.svg`);
  });

  test("a file name with a space is encoded in the URL and stored as it is", async () => {
    const result = await proof(attachArgs([ctx.files.spaced, "Spaced"]));
    expect(result.code).toBe(0);
    expect(branchFiles()).toEqual([`${hash12(ctx.files.spaced)}-my shot.png`]);
    expect(result.out).toBe(`200  https://github.com/octo/repo/blob/pr-assets/feat/shot/${hash12(ctx.files.spaced)}-my%20shot.png?raw=true`);
  });

  test("a file already named <hash12>-<name> is published under one hash prefix, and a shorter hex prefix is kept", async () => {
    const bytes = readFileSync(ctx.files.png);
    const own = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    const downloaded = join(ctx.dir, "media", `${own}-shot.png`);
    const short = join(ctx.dir, "media", "abcdef01234-keep.png");
    writeFileSync(downloaded, bytes);
    writeFileSync(short, Buffer.from([0x89, 0x50, 0x4e, 0x47, 7, 7]));
    const result = await proof(attachArgs([downloaded, "Re-attached"], [short, "Short prefix"]));
    expect(result.code).toBe(0);
    expect(branchFiles().sort()).toEqual([`${own}-shot.png`, `${hash12(short)}-abcdef01234-keep.png`].sort());
    expect(result.out).toContain(`/${BR}/${own}-shot.png?raw=true`);
  });

  test("the checkout's status, HEAD and branch are the same afterwards", async () => {
    const snapshot = () => ({
      status: sh(ctx.checkout, "status", "--porcelain"),
      head: sh(ctx.checkout, "rev-parse", "HEAD"),
      branch: sh(ctx.checkout, "branch", "--show-current"),
      branches: sh(ctx.checkout, "branch", "--list"),
      index: sh(ctx.checkout, "ls-files", "--stage"),
    });
    const before = snapshot();
    expect(before.status).toContain("untracked.txt");
    expect((await proof(attachArgs([ctx.files.png, "Shot"]))).code).toBe(0);
    expect(snapshot()).toEqual(before);
    expect(readFileSync(join(ctx.checkout, "tracked.txt"), "utf8")).toBe("two\n");
  });

  test("runs from a folder outside any git checkout, with media paths relative to it", async () => {
    const outside = join(ctx.dir, "media");
    const result = await proof(attachArgs(["shot.png", "Shot"]), { cwd: outside, env: { GIT_CEILING_DIRECTORIES: ctx.dir } });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(branchFiles()).toEqual([`${hash12(ctx.files.png)}-shot.png`]);
    expect(recordedBody()).toContain(url("feat/shot", ctx.files.png, "shot.png"));
  });

  test("a push that loses a race is rebuilt on the new tip and keeps both sessions' files", async () => {
    const plumb = (args, input) => spawnSync("git", args, { cwd: ctx.checkout, input, encoding: "utf8" }).stdout.trim();
    const blob = plumb(["hash-object", "-w", "--stdin"], "someone else's proof");
    const inner = plumb(["mktree"], `100644 blob ${blob}\tzzz-other.txt\n`);
    const tree = plumb(["mktree"], `040000 tree ${inner}\tother\n`);
    const otherCommit = sh(ctx.checkout, "-c", "user.name=Other", "-c", "user.email=o@example.com", "commit-tree", tree, "-m", "other session");
    sh(ctx.checkout, "push", "--quiet", ctx.remote, `${otherCommit}:refs/heads/seed`);
    const hook = join(ctx.remote, "hooks/pre-receive");
    writeFileSync(hook, `#!/bin/sh\nif [ ! -e "$GIT_DIR/raced" ]; then\n  : > "$GIT_DIR/raced"\n  env -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git update-ref refs/heads/${BR} ${otherCommit}\n  echo "tip moved" >&2\n  exit 1\nfi\n`);
    chmodSync(hook, 0o755);

    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(existsSync(join(ctx.remote, "raced"))).toBe(true);
    expect(branchFiles().sort()).toEqual(["other/zzz-other.txt", `${hash12(ctx.files.png)}-shot.png`].sort());
    expect(bare("rev-parse", `${BR}^`)).toBe(otherCommit);
    expect(bare("rev-list", "--count", BR)).toBe("2");
  });

  test("a URL that answers 404 exits 1, names the URL, and leaves the body already written", async () => {
    forcedStatus = 404;
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    const expected = url("feat/shot", ctx.files.png, "shot.png");
    expect(result.code).toBe(1);
    expect(result.err.split("\n")).toHaveLength(1);
    expect(result.err).toContain(expected);
    expect(result.out).toBe(`404  ${expected}`);
    expect(recordedBody()).toContain(expected);
  });

  test("a private repository, where the URL answers 404 with no login, passes when gh finds the file on the branch", async () => {
    forcedStatus = 404;
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), private: true }));
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.code).toBe(0);
    expect(result.out).toBe(`auth  ${url("feat/shot", ctx.files.png, "shot.png")}`);
  });

  test("a push git refuses exits 1 with one line and leaves the body untouched", async () => {
    const before = recordedBody();
    const hook = join(ctx.remote, "hooks/pre-receive");
    writeFileSync(hook, '#!/bin/sh\necho "permission denied to push" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const result = await proof(attachArgs([ctx.files.png, "Shot"]));
    expect(result.code).toBe(1);
    expect(result.err.split("\n")).toHaveLength(1);
    expect(recordedBody()).toBe(before);
    expect(writes()).toEqual([]);
  });
});

describe("usage errors", () => {
  const big = () => {
    const path = join(ctx.dir, "media/big.png");
    writeFileSync(path, Buffer.alloc(10 * 1024 * 1024 + 1));
    return path;
  };
  const cases = {
    "a missing file": [() => attachArgs([join(ctx.dir, "media/nope.png"), "Caption"]), "nope.png"],
    "a bad extension": [() => attachArgs([join(ctx.dir, "gh/pr.json"), "Caption"]), "pr.json"],
    "a missing caption": [() => ["attach", "--pr", PR, "--media", ctx.files.png], "caption"],
    "an empty caption": [() => attachArgs([ctx.files.png, ""]), "caption"],
    "a bad PR URL": [() => ["attach", "--pr", "https://github.com/octo/repo/issues/7", "--media", ctx.files.png, "--caption", "c"], "issues/7"],
    "an unknown flag": [() => [...attachArgs([ctx.files.png, "c"]), "--bogus", "x"], "--bogus"],
    "a file over 10 MB": [() => attachArgs([big(), "Caption"]), "big.png"],
    "a dir with ..": [() => [...attachArgs([ctx.files.png, "c"]), "--dir", "a/../b"], "a/../b"],
    "a dir with a leading slash": [() => [...attachArgs([ctx.files.png, "c"]), "--dir", "/abs"], "/abs"],
    "a task with ..": [() => [...attachArgs([ctx.files.png, "c"]), "--task", "a/../b"], "a/../b"],
    "a task with a space": [() => [...attachArgs([ctx.files.png, "c"]), "--task", "my task"], "my task"],
    "a task ending in .lock": [() => [...attachArgs([ctx.files.png, "c"]), "--task", "x.lock"], "x.lock"],
    "a task with a leading slash": [() => [...attachArgs([ctx.files.png, "c"]), "--task", "/abs"], "/abs"],
    "a task starting with a dash": [() => [...attachArgs([ctx.files.png, "c"]), "--task", "-x"], "-x"],
  };
  test.each(Object.keys(cases))("%s exits 2 having pushed and edited nothing", async (name) => {
    const [args, token] = cases[name];
    const before = recordedBody();
    const result = await proof(args());
    expect(result.code).toBe(2);
    expect(result.err).toContain(token);
    expect(result.err.split("\n")).toHaveLength(1);
    expect(tip()).toBe("");
    expect(bare("for-each-ref", "refs/heads")).toBe("");
    expect(recordedBody()).toBe(before);
    expect(ghCalls()).toEqual([]);
  });

  test("no arguments print the usage and exit 2", async () => {
    const result = await proof([]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("proof.mjs term");
    expect(result.err).toContain("proof.mjs attach");
    expect(result.err).toContain("proof.mjs prune");
  });

  test("term with an unknown flag exits 2 and writes nothing", async () => {
    const out = join(ctx.dir, "out.svg");
    writeFileSync(join(ctx.dir, "t.txt"), "hello\n");
    const result = await proof(["term", "--in", join(ctx.dir, "t.txt"), "--out", out, "--bogus", "x"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--bogus");
    expect(existsSync(out)).toBe(false);
  });
});

describe("prune", () => {
  const seed = (branch) => {
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: ctx.checkout, input: "x", encoding: "utf8" }).stdout.trim();
    const tree = spawnSync("git", ["mktree"], { cwd: ctx.checkout, input: `100644 blob ${blob}\tfile.txt\n`, encoding: "utf8" }).stdout.trim();
    const commit = sh(ctx.checkout, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit-tree", tree, "-m", "seed");
    sh(ctx.checkout, "push", "--quiet", ctx.remote, `${commit}:refs/heads/${branch}`);
  };
  const open = (...prs) => {
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), open: prs }));
  };
  const finished = (...prs) => {
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), finished: prs }));
  };
  const finishedBodies = () => JSON.parse(readFileSync(join(ctx.ghDir, "pr.json"), "utf8")).finished.map((pr) => pr.body);
  const served = async (body) => {
    const urls = body.match(/https:\/\/github\.com\/[^\s)]+/g) ?? [];
    return Promise.all(urls.map(async (link) => (await fetch(link.replace("https://github.com", webBase))).status));
  };
  const collectGarbage = () => bare("gc", "--quiet", "--prune=now");
  const prune = (task = "EL-9") => proof(["prune", "--repo", "octo/repo", "--task", task]);

  test("deletes the branch when no open PR body links into it, and leaves other branches", async () => {
    seed("pr-assets/EL-9");
    seed("pr-assets/EL-90");
    seed("main");
    open({ number: 3, body: "see https://github.com/octo/repo/blob/pr-assets/EL-90/ab-x.png?raw=true" }, { number: 4, body: null });
    const result = await prune();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("deleted pr-assets/EL-9");
    expect(tipOf("pr-assets/EL-9")).toBe("");
    expect(tipOf("pr-assets/EL-90")).not.toBe("");
    expect(tipOf("main")).not.toBe("");
  });

  test("keeps the branch and exits 1 naming each open PR whose body links into it", async () => {
    seed("pr-assets/EL-9");
    open({ number: 3, body: "![a](https://github.com/octo/repo/blob/pr-assets/EL-9/ab-x.png?raw=true)" }, { number: 5, body: "none" }, { number: 8, body: "pr-assets/EL-9/z" });
    const result = await prune();
    expect(result.code).toBe(1);
    expect(result.err.split("\n")).toHaveLength(1);
    expect(result.err).toContain("#3");
    expect(result.err).toContain("#8");
    expect(result.err).not.toContain("#5");
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
  });

  test("a --dir file's link keeps the branch while an open PR holds it, and the branch goes once none does", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9", "--dir", "EL-9"])).code).toBe(0);
    open({ number: 3, body: recordedBody() });
    const kept = await prune();
    expect(kept.code).toBe(1);
    expect(kept.err).toContain("#3");
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
    open();
    expect((await prune()).code).toBe(0);
    expect(tipOf("pr-assets/EL-9")).toBe("");
  });

  test("runs from a folder outside any git checkout", async () => {
    seed("pr-assets/EL-9");
    const result = await proof(["prune", "--repo", "octo/repo", "--task", "EL-9"], { cwd: join(ctx.dir, "media"), env: { GIT_CEILING_DIRECTORIES: ctx.dir } });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(tipOf("pr-assets/EL-9")).toBe("");
  });

  test("an absent branch exits 0, so a second run is harmless", async () => {
    seed("pr-assets/EL-9");
    expect((await prune()).code).toBe(0);
    const again = await prune();
    expect(again.code).toBe(0);
    expect(again.out).toContain("is not on octo/repo");
  });

  test("a bad task or repo exits 2 before gh runs", async () => {
    const task = await proof(["prune", "--repo", "octo/repo", "--task", "a b"]);
    expect(task.code).toBe(2);
    const repo = await proof(["prune", "--repo", "octorepo", "--task", "EL-9"]);
    expect(repo.code).toBe(2);
    expect(ghCalls()).toEqual([]);
  });

  test("attach then prune round trip: kept while the PR body links, deleted once it no longer does", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9"])).code).toBe(0);
    open({ number: 7, body: recordedBody() });
    expect((await prune()).code).toBe(1);
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
    open();
    expect((await prune()).code).toBe(0);
    expect(tipOf("pr-assets/EL-9")).toBe("");
  });

  test("after the merge the branch goes and every picture in each finished PR body still loads", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"], [ctx.files.mp4, "Clip"]), "--task", "EL-9", "--dir", "EL-9"])).code).toBe(0);
    const body = recordedBody();
    finished({ number: 7, state: "MERGED", body }, { number: 8, state: "CLOSED", body }, { number: 9, state: "MERGED", body: "no proof" }, { number: 10, state: "MERGED", body: null });
    expect(await served(body)).toEqual([200, 200]);
    const result = await prune();
    collectGarbage();
    expect(tipOf("pr-assets/EL-9")).toBe("");
    const bodies = finishedBodies();
    expect(await served(bodies[0])).toEqual([200, 200]);
    expect(await served(bodies[1])).toEqual([200, 200]);
    expect(bodies.slice(2)).toEqual(["no proof", null]);
    expect(bodies[0]).toContain("Shot");
    expect(result.code).toBe(0);
    expect(bare("for-each-ref", "refs/heads")).toBe("");
  });

  test("a second attach and prune of one task keeps the pictures of the first", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9"])).code).toBe(0);
    finished({ number: 8, state: "MERGED", body: recordedBody() });
    expect((await prune()).code).toBe(0);
    const [first] = finishedBodies();
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), body: "" }));
    expect((await proof([...attachArgs([ctx.files.svg, "Term"]), "--task", "EL-9"])).code).toBe(0);
    finished({ number: 8, state: "MERGED", body: first }, { number: 9, state: "MERGED", body: recordedBody() });
    expect((await prune()).code).toBe(0);
    collectGarbage();
    expect(tipOf("pr-assets/EL-9")).toBe("");
    for (const body of finishedBodies()) expect(await served(body)).toEqual([200]);
  });

  test("an open PR keeps the branch and leaves the merged PR's body alone", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9"])).code).toBe(0);
    const body = recordedBody();
    open({ number: 3, body });
    finished({ number: 7, state: "MERGED", body });
    const result = await prune();
    expect(result.code).toBe(1);
    expect(result.err).toContain("#3");
    expect(result.err).not.toContain("#7");
    expect(finishedBodies()).toEqual([body]);
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
  });

  test("a merged PR whose link prune cannot move keeps the branch", async () => {
    seed("pr-assets/EL-9");
    finished({ number: 7, state: "MERGED", body: "![a](https://raw.githubusercontent.com/octo/repo/pr-assets/EL-9/file.txt)" });
    const result = await prune();
    expect(result.code).toBe(1);
    expect(result.err).toContain("#7");
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
    expect(writes()).toEqual([]);
  });

  test("a body write that does not stick keeps the branch", async () => {
    expect((await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9"])).code).toBe(0);
    finished({ number: 7, state: "MERGED", body: recordedBody() });
    const file = join(ctx.ghDir, "pr.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), frozen: true }));
    const result = await prune();
    expect(result.code).toBe(1);
    expect(result.err).toContain("#7");
    expect(await served(finishedBodies()[0])).toEqual([200]);
  });
});

describe("term", () => {
  const draw = async (transcript, extra = []) => {
    const input = join(ctx.dir, "transcript.txt");
    const out = join(ctx.dir, "out.svg");
    writeFileSync(input, transcript);
    const result = await proof(["term", "--in", input, "--out", out, ...extra]);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    return readFileSync(out, "utf8");
  };
  const unescape = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const textRows = (svg) => [...svg.matchAll(/<text\b[^>]*>(.*?)<\/text>/g)].map((match) => unescape(match[1]));

  // A strict-enough reader: balanced tags, quoted attributes, one root, and no
  // bare `<` or `&` in text.
  function assertWellFormed(svg) {
    const stack = [];
    let roots = 0;
    let rest = svg.replace(/^<\?xml[^>]*\?>\s*/, "");
    while (rest.length) {
      if (rest[0] !== "<") {
        const next = rest.indexOf("<");
        const text = rest.slice(0, next === -1 ? rest.length : next);
        expect(text.replace(/&(?:amp|lt|gt|quot|#39);/g, "")).not.toMatch(/[&<>]/);
        if (stack.length === 0) expect(text.trim()).toBe("");
        rest = rest.slice(text.length);
        continue;
      }
      const tag = /^<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"<&]*")*)\s*(\/?)>/.exec(rest);
      expect(tag).not.toBeNull();
      const [whole, closing, name, , selfClosing] = tag;
      if (closing) expect(stack.pop()).toBe(name);
      else {
        if (stack.length === 0) roots++;
        if (!selfClosing) stack.push(name);
      }
      rest = rest.slice(whole.length);
    }
    expect(stack).toEqual([]);
    expect(roots).toBe(1);
  }

  const coloured = "\u001b[1m\u001b[31mFAIL\u001b[0m  a <b> & c > d \"quoted\" 'single'\n\u001b[32;1mok\u001b[0m\u001b]0;window title\u0007 second line\nplain line\n";

  test("draws a well-formed SVG that holds each line and no escape byte, with <, & and > escaped", async () => {
    const svg = await draw(coloured, ["--title", "bun test <x> & y"]);
    assertWellFormed(svg);
    expect(svg).not.toContain("\u001b");
    expect(svg).toContain("a &lt;b&gt; &amp; c &gt; d");
    expect(textRows(svg)).toEqual([
      "bun test <x> & y",
      "FAIL  a <b> & c > d \"quoted\" 'single'",
      "ok second line",
      "plain line",
    ]);
  });

  test("the same input gives byte-identical output", async () => {
    expect(await draw(coloured)).toBe(await draw(coloured));
  });

  test("a tab expands to the next multiple of 8 columns", async () => {
    const rows = textRows(await draw("a\tb\n12345678\tc\n"));
    expect(rows.slice(1)).toEqual([`a${" ".repeat(7)}b`, `12345678${" ".repeat(8)}c`]);
  });

  test("a 200-line transcript keeps the first 10 and last 49 lines with one line between that counts the rest", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
    const rows = textRows(await draw(`${lines.join("\n")}\n`)).slice(1);
    expect(rows).toHaveLength(60);
    expect(rows.slice(0, 10)).toEqual(lines.slice(0, 10));
    expect(rows.slice(11)).toEqual(lines.slice(-49));
    expect(rows[10]).toMatch(/141/);
    expect(rows[10]).toMatch(/left out/);
  });

  test("a transcript of exactly 60 lines is kept whole", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `row ${i + 1}`);
    expect(textRows(await draw(lines.join("\n"))).slice(1)).toEqual(lines);
  });

  test("a line longer than 160 columns ends in an ellipsis at 160 columns", async () => {
    const rows = textRows(await draw(`${"x".repeat(300)}\nshort\n`)).slice(1);
    expect(rows[0]).toHaveLength(160);
    expect(rows[0].endsWith("…")).toBe(true);
    expect(rows[1]).toBe("short");
  });

  test("the picture grows with the longest line and the line count", async () => {
    const size = (svg) => ({ w: Number(/width="(\d+)"/.exec(svg)[1]), h: Number(/height="(\d+)"/.exec(svg)[1]) });
    const small = size(await draw("ab\ncd\n"));
    const wide = size(await draw(`${"w".repeat(100)}\ncd\n`));
    const tall = size(await draw("ab\n".repeat(10)));
    expect(wide.w).toBeGreaterThan(small.w);
    expect(tall.h).toBeGreaterThan(small.h);
  });

  test("the picture is wide enough for the widest line at a 0.62em glyph advance plus the padding on both sides", async () => {
    const svg = await draw(`${"W".repeat(70)}\n`);
    expect(Number(/width="(\d+)"/.exec(svg)[1])).toBeGreaterThanOrEqual(Math.ceil(70 * 14 * 0.62 + 32));
  });
});

describe("the playbook", () => {
  test("every proof.mjs command and flag that opening-a-pr.md and shipping.md name is one the script accepts", async () => {
    const text = ["opening-a-pr.md", "shipping.md"].map((name) => readFileSync(join(poteto, "playbooks", name), "utf8")).join("\n");
    const spans = [...text.matchAll(/`([^`]*proof\.mjs [^`]*)`/g)].map((match) => match[1]);
    expect(spans.length).toBeGreaterThanOrEqual(2);
    const named = spans.map((span) => ({ command: /proof\.mjs (\S+)/.exec(span)[1], flags: [...span.matchAll(/--[a-z]+/g)].map((match) => match[0]) }));
    expect(new Set(named.map((item) => item.command))).toEqual(new Set(["term", "attach", "prune"]));
    for (const { command, flags } of named) {
      for (const flag of flags) {
        const result = await proof([command, flag, "x"]);
        expect(result.code).toBe(2);
        expect(result.err).not.toMatch(/unknown (flag|command)/);
      }
    }
  });
});

describe("hooks and push errors", () => {
  const WARNING = "(node:1) [DEP0040] DeprecationWarning: The punycode module is deprecated.";
  const hook = (dir, name, ...lines) => {
    const path = join(dir, "hooks", name);
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${lines.map((line) => `echo '${line}' >&2`).join("\n")}\nexit 1\n`);
    chmodSync(path, 0o755);
  };
  const gate = () => hook(join(ctx.checkout, ".git"), "pre-push", WARNING, "code gate failed");
  const seed = (branch) => {
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: ctx.checkout, input: "x", encoding: "utf8" }).stdout.trim();
    const tree = spawnSync("git", ["mktree"], { cwd: ctx.checkout, input: `100644 blob ${blob}\tfile.txt\n`, encoding: "utf8" }).stdout.trim();
    const commit = sh(ctx.checkout, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit-tree", tree, "-m", "seed");
    sh(ctx.checkout, "push", "--quiet", ctx.remote, `${commit}:refs/heads/${branch}`);
  };
  const prune = () => proof(["prune", "--repo", "octo/repo", "--task", "EL-9"]);

  test("prune deletes the proof branch past a failing pre-push hook in the checkout", async () => {
    seed("pr-assets/EL-9");
    gate();
    const result = await prune();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(tipOf("pr-assets/EL-9")).toBe("");
  });

  test("attach pushes the proof branch past a failing pre-push hook in the checkout", async () => {
    gate();
    const result = await proof([...attachArgs([ctx.files.png, "Shot"]), "--task", "EL-9"]);
    expect(result.code).toBe(0);
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
  });

  test("a refused delete reports the remote's reason, not a runtime warning printed before it", async () => {
    seed("pr-assets/EL-9");
    hook(ctx.remote, "pre-receive", WARNING, "branch is protected");
    const result = await prune();
    expect(result.code).toBe(1);
    expect(result.err).toContain("branch is protected");
    expect(result.err).not.toContain("DeprecationWarning");
    expect(tipOf("pr-assets/EL-9")).not.toBe("");
  });
});

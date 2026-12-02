#!/usr/bin/env node
// Writes a playbook's checklist into the work dir: one line per bundled step,
// and under it each project-playbook change whose quoted anchor is in that step.
//
//   node todo.mjs <playbook-stem> [--task <slug>]
//   node todo.mjs tick <step>... [--skip <reason>] [--task <slug>]
//
// The file is todo.md, or .audit/<slug>.todo.md with --task. An existing file is
// kept as it is, so a rerun prints the ticked list instead of a fresh one.
// tick marks each numbered step and the change lines under it done, or with
// --skip ends them with `skip: <reason>`, and prints the lines still open.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

import { baseNames, BUNDLED, bundledSteps, CHANGE, flat, proseLines, readPlaybook } from "./check-playbooks.mjs";

const VERB = /^ *(?:[-*]|\d+\.)\s+\*\*(After|Before|Replace|In)\*\*\s*(.*)$/;
const LIST_OR_HEADING = /^ *(?:[-*+]|\d+[.)]) |^ {0,3}#/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function repoRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.cwd();
  }
}

const stems = readdirSync(BUNDLED).filter((file) => file.endsWith(".md")).map((file) => file.slice(0, -3)).sort();
const stepsOf = (stem) => (stems.includes(stem) ? bundledSteps(readFileSync(join(BUNDLED, `${stem}.md`), "utf8")) : []);
const anchoredIn = (steps, change) => steps.some((step) => step.includes(change.anchor));

function projectChanges(dir, stem) {
  if (!existsSync(dir)) return [];
  const own = stepsOf(stem);
  const found = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".md")).sort()) {
    const { front, body } = readPlaybook(join(dir, name));
    const bases = baseNames(front);
    if (!bases.includes(stem)) continue;
    const elsewhere = bases.filter((base) => base !== stem).flatMap(stepsOf);
    const belongsToStem = (change) => anchoredIn(own, change) || !anchoredIn(elsewhere, change);
    const inFile = [];
    let current;
    for (const line of proseLines(body)) {
      const verb = VERB.exec(line);
      const change = CHANGE.exec(line);
      if (verb && change) {
        current = { name, verb: verb[1], anchor: flat(change[1]), text: verb[2].trim() };
        inFile.push(current);
      } else if (current && line.trim() && !LIST_OR_HEADING.test(line)) current.text += ` ${line.trim()}`;
      else current = undefined;
    }
    found.push(...inFile.filter(belongsToStem));
  }
  return found;
}

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? { given: false } : { given: true, value: args.splice(at, 2)[1] };
};
const task = option("--task");
const skip = option("--skip");
const [stem, ...steps] = args;
if (!stem) fail("usage: node todo.mjs <playbook-stem> [--task <slug>]\n       node todo.mjs tick <step>... [--skip <reason>] [--task <slug>]");
if (task.given && !/^[\w.-]+$/.test(task.value ?? "")) fail("--task needs a slug of letters, digits, dots, dashes or underscores");

const path = task.given ? join(process.cwd(), ".audit", `${task.value}.todo.md`) : join(process.cwd(), "todo.md");
const OPEN = /^(\s*)- \[ \] (.*)$/;
const isOpen = (line) => OPEN.test(line) && !/\bskip: /.test(line);

if (stem === "tick") {
  if (!existsSync(path)) fail(`No checklist at ${path}. Write it first with: node todo.mjs <playbook-stem>${task.given ? ` --task ${task.value}` : ""}`);
  if (skip.given && !skip.value?.trim()) fail("--skip needs a reason");
  const wanted = new Set(steps);
  if (!wanted.size || [...wanted].some((step) => !/^\d+$/.test(step))) fail("usage: node todo.mjs tick <step>... [--skip <reason>] [--task <slug>]");
  const lines = readFileSync(path, "utf8").split("\n");
  const found = new Set();
  let inStep = false;
  const close = (line) => {
    const [, indent, text] = OPEN.exec(line);
    return skip.given ? `${indent}- [ ] ${text} skip: ${skip.value.trim()}` : `${indent}- [x] ${text}`;
  };
  const next = lines.map((line) => {
    const top = /^- \[[ xX]\] (\d+)\. /.exec(line);
    if (top) {
      inStep = wanted.has(top[1]);
      if (inStep) found.add(top[1]);
    } else if (!/^\s+- \[/.test(line)) inStep = false;
    return inStep && isOpen(line) ? close(line) : line;
  });
  const missing = [...wanted].filter((step) => !found.has(step));
  if (missing.length) fail(`No step ${missing.join(", ")} in ${path}`);
  writeFileSync(path, next.join("\n"));
  const open = next.filter(isOpen);
  console.log(open.length ? `${open.length} line(s) still open:\n${open.join("\n")}` : "Every line is closed.");
  process.exit(0);
}

if (steps.length) fail("usage: node todo.mjs <playbook-stem> [--task <slug>]");
if (!stems.includes(stem)) fail(`No bundled playbook "${stem}". Valid stems: ${stems.join(", ")}`);
if (!existsSync(path)) {
  const playbookSteps = stepsOf(stem);
  const home = join(homedir(), ".agents/playbooks");
  const project = join(repoRoot(), ".agents/playbooks");
  const all = [...projectChanges(home, stem), ...(project === home ? [] : projectChanges(project, stem))];
  const stepOf = (change) => playbookSteps.findIndex((step) => step.includes(change.anchor));
  const line = (change, note = "") => `  - [ ] ${change.verb} (${change.name}${note}): ${change.text}`;
  const lines = [`# ${stem}`, ""];
  playbookSteps.forEach((step, i) => {
    lines.push(`- [ ] ${i + 1}. ${step}`);
    for (const change of all) if (stepOf(change) === i) lines.push(line(change));
  });
  const unplaced = all.filter((change) => stepOf(change) === -1);
  if (unplaced.length) {
    lines.push("", "Changes whose anchor is in no step; run check-playbooks.mjs before placing them:");
    for (const change of unplaced) lines.push(line(change, ", unplaced"));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join("\n")}\n`);
}
console.log(path);
process.stdout.write(readFileSync(path, "utf8"));

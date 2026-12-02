#!/usr/bin/env node
// Writes a playbook's checklist into the work dir: one line per bundled step,
// and under it each project-playbook change whose quoted anchor is in that step.
//
//   node todo.mjs <playbook-stem> [--task <slug>]
//
// The file is todo.md, or .audit/<slug>.todo.md with --task. An existing file is
// kept as it is, so a rerun prints the ticked list instead of a fresh one.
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

const stepsOf = (stem) => {
  const file = join(BUNDLED, `${stem}.md`);
  return !/[\\/]/.test(stem) && existsSync(file) ? bundledSteps(readFileSync(file, "utf8")) : [];
};

// Each change in a project playbook that extends `stem`, with its continuation lines.
// A change anchored in another playbook the file extends belongs to that playbook's list.
function changes(dir, stem) {
  if (!existsSync(dir)) return [];
  const own = stepsOf(stem);
  const found = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".md")).sort()) {
    const { front, body } = readPlaybook(join(dir, name));
    const bases = baseNames(front);
    if (!bases.includes(stem)) continue;
    const elsewhere = bases.filter((base) => base !== stem).flatMap(stepsOf);
    const inFile = [];
    let current;
    for (const line of proseLines(body)) {
      const verb = VERB.exec(line);
      if (verb && CHANGE.test(line)) {
        current = { name, verb: verb[1], anchor: flat(CHANGE.exec(line)[1]), text: verb[2].trim() };
        inFile.push(current);
      } else if (current && line.trim() && !LIST_OR_HEADING.test(line)) current.text += ` ${line.trim()}`;
      else current = undefined;
    }
    const anchoredIn = (steps, change) => steps.some((step) => step.includes(change.anchor));
    found.push(...inFile.filter((change) => anchoredIn(own, change) || !anchoredIn(elsewhere, change)));
  }
  return found;
}

const args = process.argv.slice(2);
const taskAt = args.indexOf("--task");
const task = taskAt === -1 ? undefined : args.splice(taskAt, 2)[1];
const [stem] = args;
const stems = readdirSync(BUNDLED).filter((file) => file.endsWith(".md")).map((file) => file.slice(0, -3)).sort();
if (!stem) fail("usage: node todo.mjs <playbook-stem> [--task <slug>]");
if (!stems.includes(stem)) fail(`No bundled playbook "${stem}". Valid stems: ${stems.join(", ")}`);
if (taskAt !== -1 && !/^[\w.-]+$/.test(task ?? "")) fail("--task needs a slug of letters, digits, dots, dashes or underscores");

const path = task ? join(process.cwd(), ".audit", `${task}.todo.md`) : join(process.cwd(), "todo.md");
if (!existsSync(path)) {
  const steps = stepsOf(stem);
  const home = join(homedir(), ".agents/playbooks");
  const project = join(repoRoot(), ".agents/playbooks");
  const all = [...changes(home, stem), ...(project === home ? [] : changes(project, stem))];
  const line = (change, note = "") => `  - [ ] ${change.verb} (${change.name}${note}): ${change.text}`;
  const lines = [`# ${stem}`, ""];
  steps.forEach((step, i) => {
    lines.push(`- [ ] ${i + 1}. ${step}`);
    for (const change of all) if (steps.findIndex((s) => s.includes(change.anchor)) === i) lines.push(line(change));
  });
  const unplaced = all.filter((change) => !steps.some((s) => s.includes(change.anchor)));
  if (unplaced.length) {
    lines.push("", "Changes whose anchor is in no step; run check-playbooks.mjs before placing them:");
    for (const change of unplaced) lines.push(line(change, ", unplaced"));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join("\n")}\n`);
}
console.log(path);
process.stdout.write(readFileSync(path, "utf8"));

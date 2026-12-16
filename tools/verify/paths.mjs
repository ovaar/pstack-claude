// The path sets the verifier loop is built on, and the two directories it
// discovers its checks from. One file per check in each directory, so a new
// check is a new pair of files and no shared table has to change.

import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PLUGIN } from "../plugin.mjs";
import { sha256 } from "./stage.mjs";

// What a Claude Code user loads. Only these paths are copied into the stage.
export const PRODUCT = [PLUGIN, ".claude-plugin", "VERSION"];
// What decides a verdict. A change here changes what PASS means.
export const JUDGE = [
  "tools/verify.mjs",
  "tools/verify",
  "tools/honesty.mjs",
  "tests/verify",
  ".claude/settings.json",
  ".github/workflows/behavior.yml",
  ".github/workflows/behavior-nightly.yml",
];
// What tells an agent to run the loop.
export const STEERING = [".claude/skills/verify", ".agents/playbooks"];
export const WATCHED = [...PRODUCT, ...JUDGE, ...STEERING];
// The skills and agents S1 holds the tree to. Setup reads it from the tree
// under test, so a commit is judged by the list it carries.
export const INVENTORY = "tools/verify/inventory.json";
// The files of JUDGE that the repository's own rules land in the same
// pull request as product code, so the push gate's split rule leaves them out.
// tests/verify/feature-map.test.mjs fails a product path no entry of the
// feature map names, and fails a map glob that matches no product path, so a
// new product path and its entry cannot land apart. S1 fails a skill or agent
// the inventory does not list, and one it lists that is gone, so neither can
// those. CONTRIBUTING.md puts an
// escapes.json entry in the pull request that fixes the bug. Nothing else of
// JUDGE has to change with product code.
export const LANDS_WITH_PRODUCT = ["tools/verify/feature-map.json", "tools/verify/escapes.json", INVENTORY];

// The most a run of the model tier may cost, in dollars, and the most model
// calls it plans. Setup refuses a plan whose caps add up to more, and the
// checker fails a run whose billed cost went over: a model tier that can be
// left running is not one to run on every change.
export const BUDGET_USD = 0.5;
export const MAX_MODEL_CALLS = 25;

const here = dirname(fileURLToPath(import.meta.url));
export const FLOWS_DIR = join(here, "flows");
export const CHECKS_DIR = join(here, "checks");

// `S2-loads-from-tree.mjs` is check S2. The id is what a receipt records.
export const idOf = (file) => basename(file, ".mjs").split("-")[0];

// Each file with its digest. Setup records the check files a run was judged
// by, and a rerun of the checker refuses to judge by any other.
export function listDir(dir) {
  const listed = readdirSync(dir)
    .filter((file) => file.endsWith(".mjs"))
    .sort()
    .map((file) => ({ id: idOf(file), file, sha256: sha256(readFileSync(join(dir, file))) }));
  const twice = listed.find((entry, at) => listed.findIndex((other) => other.id === entry.id) !== at);
  if (twice) throw new Error(`${dir} holds two files for ${twice.id}`);
  return listed;
}

export const loadDir = (dir) => Promise.all(listDir(dir).map(async (entry) => ({ ...entry, ...(await import(pathToFileURL(join(dir, entry.file)).href)) })));

// What a flow and its check must agree on: the file name, the tier, and what
// every run starts and with what. A run is a session started with arguments
// or a subcommand of the CLI, and may add variables to its environment and
// files to its config directory. The flow says what the driver starts and the
// check says what the checker accepts, so one edited alone is caught.
const entries = (map) => Object.entries(map ?? {}).sort();
const runShape = (name, start, env, files) => [name, start, entries(env), entries(files)];
export const flowShape = (flow) => [flow.file, flow.tier, flow.runs.map((run) => runShape(run.name, run.command ? ["command", run.command] : ["session", run.args ?? []], run.env, run.files)).sort()];
export const checkShape = (check) => [
  check.file,
  check.tier,
  [
    ...Object.entries(check.args ?? {}).map(([name, args]) => runShape(name, ["session", args], check.env?.[name], check.files?.[name])),
    ...Object.entries(check.commands ?? {}).map(([name, command]) => runShape(name, ["command", command], check.env?.[name], check.files?.[name])),
  ].sort(),
];

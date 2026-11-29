// Judges one headless poteto-mode session for tests/lessons-trigger-probe.sh.
// A verdict comes from the session's structured events and its lessons store,
// never from what the model wrote.
//
//   node tests/lessons-trigger-judge.mjs <events.jsonl> <snapshot-plugin-dir> <store-dir>
//
// Prints one row and exits 0 only when all four assertions hold.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const ASSERTIONS = [
  "loaded the snapshot plugin",
  "ran lessons.mjs list",
  "store holds a lesson",
  "ran lessons.mjs source",
];

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export function parseEvents(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A truncated last line is not an event.
    }
  }
  return events;
}

export function bashCommands(events) {
  const commands = [];
  for (const e of events) {
    if (e.type !== "assistant") continue;
    for (const c of e.message?.content ?? []) {
      if (c.type === "tool_use" && c.name === "Bash" && typeof c.input?.command === "string") commands.push(c.input.command);
    }
  }
  return commands;
}

export function lessonCount(store) {
  if (!existsSync(store)) return 0;
  return readdirSync(store, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .reduce((n, d) => n + readdirSync(join(store, d.name)).filter((f) => /^seen-.+\.json$/.test(f)).length, 0);
}

export function judge(events, snapshot, store) {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const commands = bashCommands(events);
  const loaded = (init?.plugins ?? []).some((p) => p?.name === "pstack" && typeof p.path === "string" && real(p.path) === real(snapshot));
  return [
    loaded,
    commands.some((c) => /lessons\.mjs["']?\s+list\b/.test(c)),
    lessonCount(store) > 0,
    commands.some((c) => /lessons\.mjs["']?\s+source\b/.test(c)),
  ];
}

export function row(name, results) {
  return `${name}  ${results.every(Boolean) ? "PASS" : "FAIL"}  ${ASSERTIONS.map((a, i) => `${i + 1} ${results[i] ? "ok" : "NO"}`).join("  ")}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [trace, snapshot, store, name = "session"] = process.argv.slice(2);
  if (!trace || !snapshot || !store) {
    console.error("usage: node tests/lessons-trigger-judge.mjs <events.jsonl> <snapshot-plugin-dir> <store-dir> [name]");
    process.exit(2);
  }
  const results = judge(parseEvents(existsSync(trace) ? readFileSync(trace, "utf8") : ""), snapshot, store);
  console.log(row(name, results));
  process.exit(results.every(Boolean) ? 0 : 1);
}

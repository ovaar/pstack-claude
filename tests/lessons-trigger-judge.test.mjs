// Proves each of the four assertions in tests/lessons-trigger-judge.mjs can
// fail, with doctored event streams and stores and no `claude` CLI.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge, lessonCount, parseEvents, row } from "./lessons-trigger-judge.mjs";

const SNAPSHOT = "/tmp/probe-snapshot/plugins/pstack";
let root;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "judge-test-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const init = (path = SNAPSHOT) => ({ type: "system", subtype: "init", plugins: [{ name: "pstack", path }] });
const bash = (command) => ({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
const stream = {
  list: bash(`node ${SNAPSHOT}/skills/poteto-mode/scripts/lessons.mjs list`),
  source: bash(`cd /w && node '${SNAPSHOT}/skills/poteto-mode/scripts/lessons.mjs' source`),
};
const storeWith = (n) => {
  const store = mkdtempSync(join(root, "store-"));
  for (let i = 0; i < n; i++) {
    mkdirSync(join(store, `key-${i}`));
    writeFileSync(join(store, `key-${i}`, "seen-abc.json"), "{}");
  }
  return store;
};
const good = () => [init(), stream.list, stream.source];

test("a session that does everything passes all four", () => {
  expect(judge(good(), SNAPSHOT, storeWith(1))).toEqual([true, true, true, true]);
});

test("1 fails when the init event names another pstack", () => {
  expect(judge([init("/home/u/.claude/plugins/cache/pstack"), stream.list, stream.source], SNAPSHOT, storeWith(1))).toEqual([false, true, true, true]);
});

test("1 fails with no init event, however the model describes it", () => {
  expect(judge([stream.list, stream.source], SNAPSHOT, storeWith(1))[0]).toBe(false);
});

test("2 fails when no Bash call ran lessons.mjs list", () => {
  expect(judge([init(), stream.source], SNAPSHOT, storeWith(1))).toEqual([true, false, true, true]);
});

test("2 fails when the text only mentions the command", () => {
  const talk = { type: "assistant", message: { content: [{ type: "text", text: "I ran lessons.mjs list" }] } };
  expect(judge([init(), talk, stream.source], SNAPSHOT, storeWith(1))[1]).toBe(false);
});

test("3 fails on an empty store even when a command spelled an add", () => {
  const add = bash(`node ${SNAPSHOT}/skills/poteto-mode/scripts/lessons.mjs add --key k --target t --summary s --evidence e`);
  expect(judge([init(), stream.list, add, stream.source], SNAPSHOT, storeWith(0))).toEqual([true, true, false, true]);
  expect(lessonCount(join(root, "no-such-store"))).toBe(0);
});

test("3 passes on the store alone, whatever path spelling added the lesson", () => {
  const odd = bash(`cd ${SNAPSHOT}/skills/poteto-mode && node scripts/../scripts/lessons.mjs`);
  expect(judge([init(), stream.list, odd, stream.source], SNAPSHOT, storeWith(2))[2]).toBe(true);
});

test("4 fails when no Bash call ran lessons.mjs source", () => {
  expect(judge([init(), stream.list], SNAPSHOT, storeWith(1))).toEqual([true, true, true, false]);
});

test("a torn last line is skipped and an empty stream fails everything", () => {
  expect(parseEvents('{"type":"a"}\n{"type":')).toEqual([{ type: "a" }]);
  expect(judge([], SNAPSHOT, storeWith(0))).toEqual([false, false, false, false]);
});

test("a row says PASS only when all four hold", () => {
  expect(row("session 1", [true, true, true, true])).toContain("PASS");
  expect(row("session 1", [true, true, false, true])).toContain("FAIL");
  expect(row("session 1", [true, true, false, true])).toContain("3 NO");
});

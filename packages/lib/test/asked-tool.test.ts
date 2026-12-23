import assert from "node:assert/strict";
import { test } from "node:test";
import { askedTool, mayAllow } from "../src/asked-tool.ts";

const asked = (tool: string, input: object) =>
  askedTool(tool, JSON.stringify(input));

void test("a command is shown as it is, with what else decides how it runs", () => {
  const r = asked("Bash", {
    command: "ls",
    description: "List",
    timeout: 5,
    run_in_background: true,
    dangerouslyDisableSandbox: false,
    allowed_domains: ["a.example"],
  });
  assert.equal(r.kind, "command");
  assert.deepEqual(r.shown, [{ label: null, text: "ls" }]);
  assert.equal(r.reason, "List");
  assert.equal(r.also.length, 1);
  assert.deepEqual(r.rest, ["timeout: 5", 'allowed_domains: ["a.example"]']);
});

void test("an edit and a new file are shown whole, and give no reason", () => {
  const edit = asked("Edit", {
    file_path: "/a",
    old_string: "x",
    new_string: "",
    replace_all: true,
  });
  assert.deepEqual([edit.path, edit.reason, edit.also.length], ["/a", null, 1]);
  assert.deepEqual(
    edit.shown.map((t) => t.text),
    ["x", ""],
  );
  const file = asked("Write", { file_path: "/a", content: "hello", mode: 493 });
  assert.deepEqual(
    file.shown.map((t) => t.text),
    ["hello"],
  );
  assert.deepEqual(file.rest, ["mode: 493"]);
});

void test("a field that isn't what's expected is shown as it is, on one line whatever it holds", () => {
  const r = asked("Bash", {
    command: "ls",
    run_in_background: "yes\ntimeout: 1",
    "a\nb": 1,
  });
  assert.deepEqual(r.also, []);
  assert.deepEqual(r.rest, [
    'run_in_background: "yes\\ntimeout: 1"',
    "a\\nb: 1",
  ]);
});

void test("a yes is for a known tool given what it needs, and for nothing else", () => {
  assert.equal(mayAllow("Bash", '{"command":"ls","new_thing":1}'), true);
  for (const [tool, input] of [
    ["WebFetch", '{"url":"https://example.com"}'],
    ["toString", "{}"],
    ["Bash", '{"command":["ls"]}'],
    ["Bash", "not JSON"],
    ["Bash", "[]"],
    ["Bash", null],
    ["Edit", '{"file_path":"/a","old_string":"x"}'],
    ["Write", '{"content":"x"}'],
  ] as const)
    assert.equal(mayAllow(tool, input), false, `${tool} ${String(input)}`);
});

void test("too long to carry, it still says what kind of thing it is", () => {
  const r = askedTool("Write", null);
  assert.deepEqual([r.kind, r.shown], ["write", []]);
});

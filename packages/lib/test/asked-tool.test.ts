import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askedTool,
  fromElsewhere,
  mayAllow,
  partOf,
  sameStep,
  settingsOf,
  stepIn,
  takesPlaceOf,
} from "../src/asked-tool.ts";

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
    ["WebFetch", '{"url":["https://example.com"]}'],
    ["WebFetch", '{"url":"example.com"}'],
    ["WebFetch", '{"url":"file:///etc/hosts"}'],
    ["WebSearch", "{}"],
    ["mcp__linear__create_issue", "[]"],
    ["mcp__linear", '{"title":"x"}'],
    ["ExitPlanMode", '{"plan":"x"}'],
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

void test("a page to fetch and a search are shown whole, and may be allowed", () => {
  const page = asked("WebFetch", {
    url: "https://example.com/?q=notes",
    prompt: "What is it?",
    new_thing: 1,
  });
  assert.deepEqual(
    [page.kind, page.wants, page.shown.map((t) => t.text), page.rest],
    [
      "web",
      "fetch a web page",
      ["https://example.com/?q=notes", "What is it?"],
      ["new_thing: 1"],
    ],
  );
  const search = asked("WebSearch", {
    query: "tides",
    allowed_domains: ["a.example"],
  });
  assert.deepEqual(
    [search.wants, search.shown.map((t) => t.text), search.rest],
    ["search the web", ["tides"], ['allowed_domains: ["a.example"]']],
  );
  assert.equal(mayAllow("WebFetch", '{"url":"https://example.com"}'), true);
  assert.equal(mayAllow("WebSearch", '{"query":"tides"}'), true);
});

void test("a page's site is said as it is, whatever its address seems to name", () => {
  for (const [url, site] of [
    ["https://docs.python.org@evil.example/x", "evil.example"],
    ["https://\u0430pple.com/", "xn--pple-43d.com"],
    ["http://localhost:8080/a", "localhost:8080"],
  ])
    assert.deepEqual(asked("WebFetch", { url }).also, [`It goes to ${site}.`]);
});

void test("a server's tool says whose it is and what it was given, and may be allowed", () => {
  const r = asked("mcp__claude_ai_Linear__create_issue", {
    title: "A\nB",
    labels: ["bug"],
  });
  assert.equal(r.wants, "use create_issue on claude.ai Linear");
  assert.deepEqual(r.shown, [
    { label: "title", text: "A\nB" },
    { label: "labels", text: '["bug"]' },
  ]);
  assert.equal(mayAllow("mcp__linear__create_issue", '{"title":"x"}'), true);
  assert.deepEqual(r.also, [
    "Claude Code calls it mcp__claude_ai_Linear__create_issue.",
  ]);
  assert.equal(asked("mcp__linear__list", {}).also.length, 2);
  assert.equal(askedTool("ExitPlanMode", null).wants, "go ahead with its plan");
  assert.equal(askedTool("Skill", null).wants, "use Skill");
});

void test("too long to carry, it still says what kind of thing it is", () => {
  const r = askedTool("Write", null);
  assert.deepEqual([r.kind, r.shown], ["write", []]);
});

const COLOR = {
  question: "Which color?",
  header: "Color",
  multiSelect: false,
  options: [
    { label: "Green (Recommended)", description: "Calm" },
    { label: "Blue", description: "", preview: "~~~\n ~ " },
  ],
};

void test("an agent's own question is read as fields, with the choice it would take, and has nothing to allow", () => {
  const r = asked("AskUserQuestion", {
    questions: [
      COLOR,
      { ...COLOR, question: "Which sizes?", multiSelect: true },
    ],
  });
  assert.equal(r.kind, "question");
  assert.deepEqual(r.asks[0], {
    question: "Which color?",
    topic: "Color",
    several: false,
    choices: [
      { label: "Green", explains: "Calm", preview: null, suggested: true },
      { label: "Blue", explains: null, preview: "~~~\n ~ ", suggested: false },
    ],
  });
  assert.equal(r.asks[1]?.several, true);
  const input = JSON.stringify({ questions: [COLOR] });
  assert.equal(mayAllow("AskUserQuestion", input), false);
  assert.equal(askedTool("AskUserQuestion", null).kind, "question");
});

void test("a question any part of which can't be read isn't shown as one", () => {
  for (const questions of [
    undefined,
    [],
    "Which color?",
    [{ ...COLOR, question: " " }],
    [{ ...COLOR, options: "Green" }],
    // A choice is answered by its place, so none may be left out.
    [{ ...COLOR, options: [...COLOR.options, { description: "no label" }] }],
    [{ ...COLOR, options: [{ label: "(Recommended)" }] }],
    [
      {
        ...COLOR,
        options: [{ label: "Blue" }, { label: "Blue (recommended)" }],
      },
    ],
    // Claude Code keeps answers by the question's words.
    [COLOR, COLOR],
    // More than a reply may answer.
    Array.from({ length: 21 }, (_, i) => ({
      ...COLOR,
      question: "Which color for " + String(i) + "?",
    })),
  ])
    assert.equal(asked("AskUserQuestion", { questions }).kind, "other");
});

void test("two steps are the same by what they do, not by how the agent describes them", () => {
  const same = (a: object, b: object, tool = "Bash") =>
    sameStep("Bash", JSON.stringify(a)) === sameStep(tool, JSON.stringify(b));
  const run = { command: "make deploy", description: "Deploy", timeout: 5 };
  assert.ok(same(run, { ...run, description: "Ship it" }));
  assert.ok(same(run, { timeout: 5, command: "make deploy" }));
  assert.ok(
    same(run, {
      ...run,
      dangerouslyDisableSandbox: false,
      run_in_background: false,
    }),
  );
  for (const other of [
    { ...run, command: "make deploy " },
    { ...run, unheard_of: false },
    { ...run, timeout: 6 },
    { ...run, run_in_background: true },
    { ...run, dangerouslyDisableSandbox: true },
    { ...run, unheard_of: 1 },
  ])
    assert.ok(!same(run, other), JSON.stringify(other));
  // What's said beside the command where a step is handed back: the rest that sameStep counts.
  assert.deepEqual(
    settingsOf(
      "Bash",
      JSON.stringify({ ...run, run_in_background: false, x: "y" }),
    ),
    ["timeout: 5", 'x: "y"'],
  );
  // The same fields given to another tool, and one that has a description of its own.
  assert.ok(!same(run, run, "Monitor"));
  assert.notEqual(
    sameStep("Task", '{"description":"a"}'),
    sameStep("Task", '{"description":"b"}'),
  );
  // Nested fields in another order, and what isn't an input at all.
  assert.equal(
    sameStep("X", '{"a":{"b":1,"c":[2,{"d":3,"e":4}]}}'),
    sameStep("X", '{"a":{"c":[2,{"e":4,"d":3}],"b":1}}'),
  );
  assert.equal(sameStep("Bash", "make deploy"), undefined);
});

void test("a command that goes to its folder first is the same command in that folder, where nothing of it could run elsewhere (githost/githost#1004)", () => {
  const at = (command: string, folder: string | null = "/home") => {
    const r = stepIn("Bash", JSON.stringify({ command, timeout: 5 }), folder);
    const given = JSON.parse(r.input) as { command: string; timeout: number };
    assert.equal(given.timeout, 5);
    return [r.folder, given.command];
  };
  for (const [command, folder, rest] of [
    ["cd /srv/harbor && make deploy", "/srv/harbor", "make deploy"],
    ["cd /srv/harbor/ && make 2>&1 | tail", "/srv/harbor", "make 2>&1 | tail"],
    ["cd '/srv/my harbor' && a && b", "/srv/my harbor", "a && b"],
    [' cd  "/srv/my harbor"&& a &> log', "/srv/my harbor", "a &> log"],
    ["cd / && ls", "/", "ls"],
    ["cd /srv/harbor &&\n  make", "/srv/harbor", "make"],
  ] as const) {
    assert.deepEqual(at(command), [folder, rest], command);
    assert.deepEqual(at(command, null), [folder, rest], command);
  }
  // Two of them are the first folder's, and what's left is told apart from the command alone.
  assert.deepEqual(at("cd /srv && cd /srv/harbor && make"), [
    "/srv",
    "cd /srv/harbor && make",
  ]);
  for (const command of [
    // The last part would run where the agent stands, if the folder were gone.
    "cd /srv/harbor && make; rm -rf build",
    "cd /srv/harbor && make || rm -rf build",
    "cd /srv/harbor && make & rm -rf build",
    "cd /srv/harbor && make &",
    "cd /srv/harbor && make\nrm -rf build",
    // A shell reads these spaces as part of the word: another program than ./make, or than cd.
    ...["\u00a0", "\u2028", "\ufeff", "\r", "\v", "\f"].flatMap((c) => [
      `cd /srv/harbor && ${c}./make`,
      `cd /srv/harbor &&\n${c}./make`,
      `${c}cd /srv/harbor && ./make`,
      `cd${c}/srv/harbor && ./make`,
      `cd /srv/harbor${c}&& ./make`,
    ]),
    // What it reads is left by the cd.
    'cd /srv/harbor && rm -rf "$OLDPWD"',
    "cd /srv/harbor && rm -rf ${OLDPWD}",
    "cd /srv/harbor && rm -rf $_",
    "cd /srv/harbor && rm -rf ${_}",
    "cd /srv/harbor && rm -rf ~-/build",
    "cd /srv/harbor && cd - && make",
    'cd /srv/harbor && cd "-" && make',
    "cd /srv/harbor && pushd - && make",
    // Which folder it is can't be told.
    "cd harbor && make",
    "cd ~/harbor && make",
    "cd $HOME && make",
    'cd "/srv/$NAME" && make',
    "cd /srv/$NAME && make",
    "cd /srv/a b && make",
    "cd -P /srv/harbor && make",
    "cd /srv/harbor; make",
    "cd /srv/harbor || make",
    "cd /srv/harbor",
    "cd /srv/harbor &&",
    "make deploy",
    "true && cd /srv/harbor && make",
  ])
    assert.deepEqual(at(command), ["/home", command], command);
  // Only Claude Code's shell, and only what can be read.
  const other = JSON.stringify({ command: "cd /srv && ls" });
  assert.deepEqual(stepIn("Monitor", other, "/a"), {
    input: other,
    folder: "/a",
  });
  assert.deepEqual(stepIn("Bash", "cd /srv && ls", null), {
    input: "cd /srv && ls",
    folder: null,
  });
});

void test("a command asked for by itself is part of the longer one that ran it (githost/githost#1004)", () => {
  const push = "git push origin HEAD:main";
  const within = (part: string, whole: string, tool = "Bash") =>
    partOf(
      { tool: "Bash", input: JSON.stringify({ command: part }) },
      { tool, input: JSON.stringify({ command: whole, description: "x" }) },
    );
  for (const whole of [
    `git add -A && git commit -m "Tides" && ${push}`,
    `cd tides; ${push} 2>&1; echo "exit=$?"`,
    `${push} | tail -3`,
    `npm test\n${push}\ngit status`,
    `(${push})`,
  ])
    assert.ok(within(push, whole), whole);
  for (const whole of [
    push,
    `${push}-2`,
    `${push} --force`,
    `echo ${push}`,
    `sudo ${push}`,
    "git add -A && git commit",
  ])
    assert.ok(!within(push, whole), whole);
  // A long line is read once, however often the short one's word stands in it: seconds, when it was read anew each time.
  const began = performance.now();
  assert.ok(!within("x", "a" + " x".repeat(49_000)));
  assert.ok(performance.now() - began < 1_000);
  // One that comes twice counts where it stands by itself.
  assert.ok(within("make", "make deploy && make"));
  // The longer one is no part of the shorter, and nothing is part of another tool's step or of what can't be read.
  assert.ok(!within(`npm test && ${push}`, push));
  assert.ok(!within(push, `npm test && ${push}`, "Monitor"));
  assert.ok(!within("", "npm test"));
  assert.ok(
    !partOf({ tool: "Bash", input: "{}" }, { tool: "Bash", input: null }),
  );
});

void test("a command asked for where the longer one goes first takes its place too (githost/githost#1004)", () => {
  const tides = "npm run tides";
  const takes = (command: string, folder: string, whole = "/srv/clone") =>
    takesPlaceOf(
      { tool: "Bash", input: JSON.stringify({ command: tides }), folder },
      { tool: "Bash", input: JSON.stringify({ command }), folder: whole },
    );
  // As a real agent asked for it, from the top of its clone.
  const long = `cd harbor/tides && cat tides.js && ${tides} 2>&1; echo "exit=$?"`;
  assert.ok(takes(long, "/srv/clone/harbor/tides"));
  assert.ok(takes(long, "/srv/clone"));
  for (const line of [
    `cd "harbor/tides"; ${tides} | tail`,
    `cd './harbor/tides/' && ls && ${tides}`,
    `cd ../clone/harbor/tides\n${tides}`,
    `cd /srv/clone/harbor/tides && ls; ${tides}`,
  ])
    assert.ok(takes(line, "/srv/clone/harbor/tides"), line);
  for (const [line, folder] of [
    // Another folder is another step.
    [long, "/srv/clone/harbor"],
    [long, "/srv/clone/harbor/tides/old"],
    [`ls; cd harbor/tides && ${tides}`, "/srv/clone/harbor/tides"],
    // Where it goes can't be read.
    [`cd - && ${tides}`, "/srv/clone/-"],
    [`cd $HOME && ${tides}`, "/srv/clone/$HOME"],
    // Another command.
    ["cd harbor/tides && npm run tides-all", "/srv/clone/harbor/tides"],
  ] as const)
    assert.ok(!takes(line, folder), line);
});

void test('a server\'s tool names its server, and one named like githost is only "the server" (githost/githost#948)', () => {
  const server = (tool: string) => askedTool(tool, "{}").server;
  assert.equal(server("mcp__linear__create_issue"), "linear");
  assert.equal(
    server("mcp__claude_ai_Linear__create_issue"),
    "claude.ai Linear",
  );
  assert.equal(server("mcp__githost__send"), "the server");
  assert.equal(server("mcp__Git_Host__send"), "the server");
  assert.equal(server("Bash"), null);
});

void test("a command allowed in one folder is said as one line that goes there, where a line can say it (githost/githost#1004)", () => {
  const from = (command: string, folder = "/srv/harbor", tool = "Bash") =>
    fromElsewhere(tool, JSON.stringify({ command, timeout: 5 }), folder);
  assert.equal(from("npm run tides"), "cd /srv/harbor && npm run tides");
  assert.equal(from("a && b | c"), "cd /srv/harbor && a && b | c");
  assert.equal(from("make", "/srv/my harbor"), "cd '/srv/my harbor' && make");
  assert.equal(from("make", "/srv/ada's"), 'cd "/srv/ada\'s" && make');
  assert.equal(from("make", "/"), "cd / && make");
  for (const command of [
    // Part of it would run elsewhere if the folder were gone, or it reads what the cd left.
    "make; make install",
    "make || true",
    "make\nmake install",
    "make &",
    'rm -rf "$OLDPWD"',
    // Claude Code holds a cd and a git together.
    "git push origin main",
    "make && git commit -m x",
    // The space ahead of it would be lost, and it's another command then.
    " make",
  ])
    assert.equal(from(command), undefined, command);
  assert.equal(from("make", "/srv/$x"), "cd '/srv/$x' && make");
  assert.equal(from("make", "/srv/$'x"), undefined);
  assert.equal(from("make", "harbor"), undefined);
  assert.equal(from("make", "/srv/harbor", "Write"), undefined);
});

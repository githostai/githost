// The session page's transcript: Claude Code's jsonl read into rows, a tool's result filling its
// row in place, acts placed after the line they followed, and which acts are this session's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keepConversation } from "@githost/lib/conversation";
import {
  deliveryOf,
  endedAs,
  parse,
  type Row,
  toolBase,
  toolName,
  toolWhat,
} from "@githost/lib/transcript";
import {
  endedWords,
  HOLD_BYTES,
  holds,
  ownAct,
  placeActs,
} from "../src/lib/transcript-page.ts";

const T0 = Date.UTC(2026, 11, 14, 9, 0);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const line = (o: object) => JSON.stringify(o);

const jsonl = [
  line({
    type: "user",
    timestamp: iso(0),
    message: { role: "user", content: "Fold before the lookup." },
  }),
  line({
    type: "assistant",
    timestamp: iso(1),
    message: { content: [{ type: "text", text: "Reading it." }] },
  }),
  line({
    type: "assistant",
    timestamp: iso(2),
    message: {
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "git push origin HEAD" },
        },
      ],
    },
  }),
  line({
    type: "user",
    timestamp: iso(4),
    message: {
      content: [{ type: "tool_result", tool_use_id: "t1", content: "pushed" }],
    },
  }),
  line({
    type: "assistant",
    timestamp: iso(5),
    message: { content: [{ type: "text", text: "Pushed." }] },
  }),
].join("\n");

void test("rows: told, said, a tool with its result filled in place, numbered by line", () => {
  const { rows, rest, next } = parse(jsonl + "\n");
  assert.deepEqual(
    rows.map((r) => [r.kind, r.n]),
    [
      ["told", 1],
      ["said", 2],
      ["tool", 3],
      ["said", 5],
    ],
  );
  const tool = rows[2];
  assert.ok(tool?.kind === "tool");
  assert.equal(tool.name, "Bash");
  assert.equal(tool.result, "pushed");
  assert.equal(rest, "");
  assert.equal(next, 6);
});

void test("a partial last line waits for the next page", () => {
  const cut = jsonl.length - 10;
  const first = parse(jsonl.slice(0, cut));
  assert.equal(first.rows.length, 3);
  assert.notEqual(first.rest, "");
  const second = parse(first.rest + jsonl.slice(cut) + "\n", first.next);
  assert.deepEqual(
    second.rows.map((r) => [r.kind, r.n]),
    [["said", 5]],
  );
});

const page = "/agents/ada/sessions/0123456789abcdef0123";
const here = `https://h.example${page}`;
const other = "https://h.example/agents/ada/sessions/fedcba9876543210fedc";
const at = (min: number) => T0 + min * 60_000;

void test("acts: a push's session page decides; without one, the session's time does", () => {
  const s = { start: T0, end: at(10), url: page };
  assert.equal(ownAct(at(3), here, s), true, "this session, named");
  assert.equal(
    ownAct(at(3), other, s),
    false,
    "another session of the same agent, in the window",
  );
  assert.equal(ownAct(at(30), here, s), true, "named, after the session ended");
  assert.equal(ownAct(at(4), null, s), true, "unnamed, in the window");
  assert.equal(ownAct(at(40), null, s), false, "unnamed, after it");
  assert.equal(
    ownAct(at(5), "https://claude.ai/code/session_x", s),
    true,
    "another kind of session, in the window",
  );
  assert.equal(
    ownAct(at(5), null, { start: T0, end: null, url: page }),
    true,
    "a live session has no end",
  );
});

void test("a scoped agent's session page matches with its login's slash encoded or not", () => {
  const mine = "/agents/ada%2Fada-runs/sessions/0123456789abcdef0123";
  const s = { start: T0, end: at(10), url: mine };
  assert.equal(
    ownAct(
      at(30),
      "https://h.example/agents/ada/ada-runs/sessions/0123456789abcdef0123",
      s,
    ),
    true,
  );
  assert.equal(
    ownAct(
      at(3),
      "https://h.example/agents/ada/ada-runs/sessions/fedcba9876543210fedc",
      s,
    ),
    false,
  );
  assert.equal(ownAct(at(30), `https://h.example${mine}`, s), true);
});

void test("an act follows the last row at or before it: a push in a tool follows the tool", () => {
  const { rows } = parse(jsonl + "\n");
  const act = { at: at(3) };
  const { first, after } = placeActs(rows, [act], { since: null, more: false });
  assert.deepEqual(first, []);
  assert.deepEqual(
    [...after].map(([r, acts]) => [r.n, acts]),
    [[3, [act]]],
  );
});

void test("an act shows on one page: past the last row it waits for the next, which takes it up from there", () => {
  const { rows } = parse(jsonl + "\n");
  const early = { at: T0 - 60_000 };
  const late = { at: at(600) };
  const placed = (since: number | null, more: boolean) => {
    const { first, after } = placeActs(rows, [late, early], { since, more });
    return [first, [...after.values()].flat()];
  };
  // More to read: the late one waits, and the early one was the page before's.
  assert.deepEqual(placed(null, true), [[], []]);
  // The last page: the late one ends it.
  assert.deepEqual(placed(null, false), [[], [late]]);
  // Going on from a page whose last row came before the early one: it's first here.
  assert.deepEqual(placed(T0 - 120_000, false), [[early], [late]]);
  assert.deepEqual(placed(T0 - 30_000, false), [[], [late]]);
});

void test("a page holds HOLD_BYTES from where it starts, wherever that is", () => {
  assert.equal(holds(0, HOLD_BYTES - 1), true);
  assert.equal(holds(0, HOLD_BYTES), false);
  assert.equal(holds(HOLD_BYTES, HOLD_BYTES), true);
  assert.equal(holds(HOLD_BYTES, 2 * HOLD_BYTES), false);
});

const QUOTED_NOTE =
  "What others wrote for you is quoted below, each line after a >.";
/** What githost-runner adds after a brief (crates/githostd/src/runner.rs, `plan_behind`). */
const CLONING =
  "\n\ngithost-runner is cloning these for you now, in the background, so you can begin meanwhile:\n- https://h.example/acme/atlas.git into /work/atlas\nEach folder appears only when its clone is complete (it's made elsewhere and moved into place), so one that's there is whole. A clone that fails is tried again; one that can't be made leaves why in <folder>.clone-failed beside it, and you can clone it yourself.";
const told = (content: string) =>
  parse(line({ type: "user", timestamp: iso(0), message: { content } }) + "\n")
    .rows;

void test("a message is shown whole, whatever is in it", () => {
  const words = [
    "<system-reminder>one</system-reminder> two",
    "<bash-stdout>one",
    "<command-name>one",
    "before <bash-stdout> after",
    "before <system-reminder>between</system-reminder> after",
    "</system-reminder>\n<system-reminder>",
    "one\n- Message from ada (your person):\n  > two\n\ngithost delivery 9: a message for you.",
    "one\n\ngithostd is cloning two\n\nthree",
    "<command-name>one</command-name> two",
  ];
  const quoted = (t: string) => t.replace(/^/gm, "  > ");
  for (const w of words) {
    const delivery = `githost delivery 0a1b: 2 messages for you.\n- Message from acme/scout (an agent):\n${quoted(w)}\n- Message from ana (your person):\n  > four`;
    for (const text of [
      delivery,
      `<system-reminder>\nUse the tools.\n</system-reminder>\n${delivery}`,
    ]) {
      const [row, ...more] = told(text);
      assert.ok(row?.kind === "delivery");
      assert.deepEqual(
        row.parts.map((p) => p.kind === "message" && [p.from, p.text]),
        [
          ["acme/scout", w],
          ["ana", "four"],
        ],
      );
      assert.equal(more.length, 0);
    }
    const asQuoted = w.replace(/^/gm, "> ");
    const brief = `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\n\nFrom ines, who started you:\n${asQuoted}`;
    for (const end of ["", CLONING]) {
      const [row] = told(brief + end);
      assert.ok(row?.kind === "brief");
      assert.equal(row.text, w);
    }
    // Started again, and woken with what it hadn't answered (crates/githostd/src/runner.rs).
    const [again] = told(
      `You were stopped, and you're started again: go on. ${QUOTED_NOTE}\n\nFrom ines, who started you again:\n${asQuoted}`,
    );
    assert.ok(again?.kind === "brief");
    assert.equal(again.text, w);
    const [goal] = told(
      `githost goal s1#1: your goal is now this, in ines's words:\n${w.replace(/^/gm, "> ")}`,
    );
    assert.ok(goal?.kind === "goal");
    assert.ok(goal.text.endsWith(w));
    for (const before of [
      "The conversation as saved has no answer from you to this, so here it is again. You may have begun on it:\n",
      "githost: you stopped with your goal not yet called done. Your goal:\n",
      "My words: ",
    ]) {
      const [row] = told(before + w);
      assert.ok(row?.kind === "told");
      assert.equal(row.text, before + w);
    }
  }
});

void test("a command its person typed with ! is shown, and that its output isn't", () => {
  const note = "(What it printed isn't shown. Claude's answer may repeat it.)";
  const texts = (content: string) =>
    told(content).map((r) => r.kind === "told" && r.text);
  assert.deepEqual(texts("<bash-input>echo heron</bash-input>"), [
    "! echo heron",
  ]);
  for (const out of [
    "<bash-stdout>heron</bash-stdout><bash-stderr></bash-stderr>",
    "<bash-stdout>heron</bash-stdout>heron",
    "<bash-stdout>heron",
  ])
    assert.deepEqual(texts(out), [note]);
  assert.deepEqual(
    texts("<local-command-stderr>heron</local-command-stderr>"),
    [],
  );
});

void test("a delivery's messages keep their sender and words, dated or under a heading", () => {
  const d = deliveryOf(
    "githost delivery 0a1b: 2 messages for you.\n- Message from ana (your person), sent just now (Dec 18, 3:19 PM UTC):\n  > Go.\nWhile you were away (some of this may be settled by now: check before acting on it):\n- Message from acme/bo (agent) (meant for acme/wren, now retired, so it comes to you), sent 6 hours ago (Dec 18, 9:14 AM UTC):\n  > Hold.",
  );
  assert.deepEqual(d?.parts, [
    { kind: "message", from: "ana", who: "your person", text: "Go." },
    { kind: "message", from: "acme/bo", who: "agent", text: "Hold." },
  ]);
  // Several handed over together.
  const pile = deliveryOf(
    "githost delivery 0a1b (with 2c3d, 4e5f): a message for you.\n- Message from ana (your person):\n  > Go.",
  );
  assert.equal(pile?.id, "0a1b");
  assert.equal(pile.parts.length, 1);
});

void test("the conversation: the brief without the runner's instructions, deliveries by who sent them, no machinery", () => {
  const brief =
    `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\nYour goal: acme/atlas#3.\nNo one watches this terminal.\n\nFrom ines, who started you:\n> Please **fold** it.` +
    CLONING;
  const delivery =
    'githost delivery 0a1b: a message for you, and 1 subject settled since you last looked.\n- Message from ana (your person):\n  > First line.\n  >\n  > - a list\n- acme/atlas#3 "Fold": you\'re mentioned; ana commented. Read: https://h.example/acme/atlas/issues/3\n  > Looks **good**.\n  >\n  > Ship it.';
  const text =
    [
      line({
        type: "user",
        timestamp: iso(0),
        message: { role: "user", content: brief },
      }),
      line({
        type: "attachment",
        timestamp: iso(1),
        attachment: { type: "queued_command", prompt: delivery },
      }),
      line({
        type: "user",
        timestamp: iso(2),
        message: { role: "user", content: delivery },
      }),
      line({
        type: "user",
        timestamp: iso(3),
        message: {
          role: "user",
          content: "<system-reminder>\nUse the tools.\n</system-reminder>",
        },
      }),
      line({
        type: "attachment",
        timestamp: iso(3),
        attachment: { type: "environment" },
      }),
      line({ type: "queue-operation", timestamp: iso(3), content: delivery }),
      line({
        type: "user",
        timestamp: iso(4),
        message: {
          role: "user",
          content:
            "githost goal s1#1: your goal is now acme/atlas#4, set by ines. Read: https://h.example/acme/atlas/issues/4",
        },
      }),
    ].join("\n") + "\n";
  const { rows } = parse(text);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["brief", "delivery", "goal"],
  );
  const [b, d] = rows;
  assert.ok(b?.kind === "brief");
  assert.equal(b.by, "ines");
  assert.equal(b.text, "Please **fold** it.");
  assert.ok(d?.kind === "delivery");
  assert.deepEqual(d.parts, [
    {
      kind: "message",
      from: "ana",
      who: "your person",
      text: "First line.\n\n- a list",
    },
    {
      kind: "subject",
      text: 'acme/atlas#3 "Fold": you\'re mentioned; ana commented.',
      href: "https://h.example/acme/atlas/issues/3",
      quote: "Looks **good**.\n\nShip it.",
    },
  ]);
});

void test("where its machine went back, the line that was cut goes unsaid and what came after it shows", () => {
  const said = (text: string) =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    });
  const back = (at: string) => JSON.stringify({ type: "githost", back: at });
  const { rows } = parse(
    `${said("one")}\n${said("two").slice(0, 30)}\n${back("2026-12-21T22:55:00.000Z")}\n${said("three")}\n${back("")}\n`,
  );
  assert.deepEqual(
    rows.map((r) =>
      r.kind === "back" ? r.to : r.kind === "said" ? r.text : r.kind,
    ),
    ["one", Date.parse("2026-12-21T22:55:00.000Z"), "three", null],
  );
});

void test("githost's word through a Stop hook shows as githost's, at its time; other hook output and meta stay hidden", () => {
  const hook = (content: string, at: number) =>
    line({
      type: "user",
      timestamp: iso(at),
      isMeta: true,
      rowSource: "hook",
      hookText: true,
      hookTextLead:
        "The text below is the output of a hook that the user set up.",
      message: { role: "user", content },
    });
  const text =
    [
      hook(
        "Stop hook feedback:\ngithost: you stopped with your goal not yet called done.\n> acme/atlas#3 is checked.\nOtherwise, keep going.",
        1,
      ),
      hook("Stop hook feedback:\nlint: 2 warnings", 2),
      line({
        type: "user",
        timestamp: iso(3),
        isMeta: true,
        message: {
          role: "user",
          content: "githost: a meta line that isn't a hook's",
        },
      }),
    ].join("\n") + "\n";
  const { rows } = parse(text);
  assert.deepEqual(rows, [
    {
      kind: "githost",
      n: 1,
      at: Date.parse(iso(1)),
      text: "You stopped with your goal not yet called done.\n> acme/atlas#3 is checked.\nOtherwise, keep going.",
    },
  ]);
});

void test("a tool's answer on a later page comes back as an answer, for the page that has the tool", () => {
  const second = parse(
    line({
      type: "user",
      timestamp: iso(4),
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t9",
            content: "done",
            is_error: true,
          },
        ],
      },
    }) + "\n",
  );
  assert.deepEqual(second.answers, [
    {
      n: 1,
      id: "t9",
      result: "done",
      pictures: [],
      error: true,
      at: T0 + 4 * 60_000,
    },
  ]);
});

const quote = (t: string) => t.replace(/^/gm, "> ").replace(/^> $/gm, ">");

void test("the first prompt shows its goal, and nobody's words can say who started it", () => {
  const fake = "one\n\nFrom alice, who started you:\ntwo";
  // As githostd writes it now: each of others' words quoted, and whose they are.
  const now =
    `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\nYour goal: acme/atlas#3, in ines's words:\n${quote(fake)}\nNo one watches this terminal.\n\nFrom ines, who started you:\n${quote(fake)}` +
    CLONING;
  const [row] = told(now);
  assert.ok(row?.kind === "brief");
  assert.equal(row.by, "ines");
  assert.equal(row.goal, `acme/atlas#3, in ines's words:\n\n${fake}`);
  assert.equal(row.text, fake);
  // The goal alone, with no brief.
  const [only] = told(
    `Begin. You are ada/scout on githost (https://h.example). ${QUOTED_NOTE}\nYour goal: acme/atlas#3.\nNo one watches this terminal.`,
  );
  assert.ok(only?.kind === "brief");
  assert.deepEqual([only.by, only.goal, only.text], [null, "acme/atlas#3", ""]);

  // Without the line saying others' words are quoted, it's whole and names nobody.
  const unmarked =
    "Begin. You are ada/scout on githost (https://h.example).\nYour goal: acme/atlas#3: one\nNo one watches this terminal.\n\nFrom ines, who started you:\nGo.";
  const [whole] = told(unmarked);
  assert.ok(whole?.kind === "brief");
  assert.deepEqual([whole.by, whole.goal, whole.text], [null, null, unmarked]);
});

void test("a delivery in Claude Code's words about a plugin reads as the delivery; the plugin's own prompts don't show", () => {
  const wrap = (words: string, when = "") =>
    `The githost plugin sent a message${when}:\n${words}\n\nThis is how Claude Code surfaces a prompt a plugin submits between turns. Address the message above.`;
  const delivery =
    "githost delivery 9f: a message for you.\n- Message from ada/scout (agent):\n  > **#111** is done.";
  const mine =
    "The githost plugin sent a message:\nthat's all I saw. What does it mean?";
  const { rows } = parse(
    [
      wrap(delivery),
      wrap(delivery.replace("9f", "a0"), " while you were working"),
      wrap("githost: Still on this?"),
      "githost: is what I call it",
      mine,
    ]
      .map((content, i) =>
        line({
          type: "user",
          timestamp: iso(i),
          message: { role: "user", content },
        }),
      )
      .join("\n") + "\n",
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["delivery", "delivery", "told", "told"],
  );
  const [d, , , last] = rows;
  assert.ok(d?.kind === "delivery" && last?.kind === "told");
  assert.deepEqual(d.parts, [
    {
      kind: "message",
      from: "ada/scout",
      who: "agent",
      text: "**#111** is done.",
    },
  ]);
  assert.equal(last.text, mine);
});

void test("an MCP tool reads as its server's: githost · send, and its own name for counting", () => {
  assert.equal(toolName("Bash"), "Bash");
  assert.equal(toolName("mcp__githost__send"), "githost · send");
  assert.equal(
    toolName("mcp__plugin_githost_githost__comment"),
    "githost · comment",
  );
  assert.equal(
    toolName("mcp__claude_ai_VizMode__scene_guide"),
    "VizMode · scene_guide",
  );
  assert.equal(
    toolName("mcp__cloudflare-docs__search_cloudflare_documentation"),
    "cloudflare-docs · search_cloudflare_documentation",
  );
  assert.equal(toolBase("githost · send"), "send");
  assert.equal(toolBase("Read"), "Read");
});

void test("why a conversation stays on its computer is said where it stops, and what's said later follows", () => {
  const said = line({
    type: "assistant",
    timestamp: iso(1),
    message: { content: [{ type: "text", text: "Reading it." }] },
  });
  const kept = (why: string) => line({ type: "githost", kept: why });
  const texts = (lines: string[]) =>
    parse(lines.join("\n") + "\n").rows.map((r) =>
      "text" in r ? r.text : r.kind,
    );
  const [waits, then] = texts([kept("rules-unknown"), said]);
  assert.match(waits ?? "", /^What was said here was kept on the computer/);
  assert.equal(then, "Reading it.");
  const last = parse([said, kept("rules-unknown")].join("\n") + "\n").rows.at(
    -1,
  );
  assert.ok(last?.kind === "note" && last.held === true);
  const [first, held] = texts([said, kept("data-rule")]);
  assert.equal(first, "Reading it.");
  assert.match(held ?? "", /^The rest of this conversation was kept/);
});

/**
 * The shortest lines a session could send that show a row of each kind. A new kind doesn't type-check
 * until it has its own here.
 */
const SHORTEST: Record<Row["kind"], readonly object[]> = {
  brief: words("Begin. You are a/b."),
  delivery: words(
    "githost delivery 1: a message for you.\n- Message from b (agent):\n  > c",
  ),
  goal: words("githost goal a#1: b"),
  githost: words("githost: b").map((l) => ({
    type: l.type,
    isMeta: true,
    hookText: true,
    message: l.message,
  })),
  told: [
    ...words("a"),
    { type: "attachment", attachment: { type: "queued_command", prompt: "a" } },
  ],
  said: [says({ type: "text", text: "a" })],
  thought: [says({ type: "thinking", thinking: "a" })],
  tool: [
    says({ type: "tool_use", id: "1", name: "A", input: {} }),
    says({ type: "tool_use", id: "1", name: "Bash", input: { command: "a" } }),
  ],
  note: [
    { type: "user", isCompactSummary: true, message: { content: "" } },
    { type: "system", subtype: "compact_boundary" },
    { type: "githost", kept: "before-yes" },
    { type: "githost", kept: "data-rule" },
    { type: "githost", kept: "rules-unknown" },
    { type: "githost", late: "from", kept: 0 },
    { type: "githost", late: "to" },
    { type: "githost", note: "a" },
  ],
  back: [{ type: "githost", back: "" }],
};

/** A person's words, in both forms Claude Code writes them. */
function words(text: string) {
  return [text, [{ type: "text", text }]].map((content) => ({
    type: "user",
    message: { content },
  }));
}

function says(part: object) {
  return { type: "assistant", message: { content: [part] } };
}

/** What githost keeps of a line as it arrives, where one that would come out longer keeps nothing. */
const arrived = (text: string): string =>
  new TextDecoder().decode(
    keepConversation(new TextEncoder().encode(text), false),
  );

void test("the shortest line there is of each kind of row is kept as it arrives", () => {
  for (const [kind, lines] of Object.entries(SHORTEST))
    for (const l of lines) {
      const text = line(l) + "\n";
      assert.deepEqual(
        parse(text).rows.map((r) => r.kind),
        [kind],
        text,
      );
      assert.equal(arrived(text), text);
    }
});

void test("the shortest answer of a tool is kept as it arrives, in each of its forms", () => {
  const answer = { type: "tool_result", tool_use_id: "1" };
  for (const part of [
    { ...answer, content: "a" },
    { ...answer, is_error: true, content: "a" },
    { ...answer, content: [{ type: "text", text: "a" }] },
    { ...answer, content: [{ type: "image" }] },
    { ...answer, content: "" },
  ]) {
    const text = line({ type: "user", message: { content: [part] } }) + "\n";
    assert.equal(parse(text).answers.length, 1);
    assert.equal(arrived(text), text);
  }
});

void test("a tool's answer names the pictures it looked at, with their size where the line says, beside its words", () => {
  const id = "a".repeat(64);
  const line = (v: unknown) => JSON.stringify(v);
  const used = line({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "p1",
          name: "Read",
          input: { file_path: "/w/shot.png" },
        },
      ],
    },
  });
  const answer = line({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "p1",
          content: [
            { type: "image", picture: id, bytes: 9, width: 1440, height: 900 },
            { type: "text", text: "Two pictures." },
            // One line that gives no size, one from before pictures were kept, and one that names no picture we'd ask for.
            { type: "image", picture: id, bytes: 9, width: 0 },
            { type: "image" },
            { type: "image", picture: "../../x" },
          ],
        },
      ],
    },
  });
  const pictures = [
    { id, size: { width: 1440, height: 900 } },
    { id, size: null },
    { id: null, size: null },
    { id: null, size: null },
  ];
  const [row] = parse(`${used}\n${answer}\n`, 1, new Map(), 0).rows;
  assert.ok(row?.kind === "tool");
  assert.equal(row.result, "Two pictures.");
  assert.deepEqual(row.pictures, pictures);
  // On a later page than the tool, they come with its answer.
  assert.deepEqual(
    parse(`${answer}\n`, 1, new Map(), 0).answers.map((a) => a.pictures),
    [pictures],
  );
});

void test("what Claude Code writes itself on opening a cut-off conversation isn't shown as the agent's words", () => {
  const line = (model: string, text: string) =>
    `${JSON.stringify({ type: "assistant", message: { model, content: [{ type: "text", text }] } })}\n`;
  const { rows } = parse(
    line("<synthetic>", "No response requested.") +
      line("<synthetic>", "API Error: 500") +
      line("claude-sonnet-5-6", "No response requested."),
  );
  // Its errors are, and so is the same sentence where the agent said it.
  assert.deepEqual(
    rows.map((r) => (r.kind === "said" ? r.text : r.kind)),
    ["API Error: 500", "No response requested."],
  );
});

void test("a message to a subagent says what it's about, not the id it went to", () => {
  const to = "a4180ec8f2d2d6865";
  assert.equal(
    toolWhat("SendMessage", {
      to,
      summary: "Sort the names",
      message: "Sort.",
    }),
    "Sort the names",
  );
  assert.equal(
    toolWhat("AskUserQuestion", {
      questions: [{ question: "Which color?", options: [] }],
    }),
    "Which color?",
  );
  assert.equal(toolWhat("AskUserQuestion", {}), "");
  assert.equal(
    toolWhat("SendMessage", { to, message: "Sort the names.\nThen stop." }),
    "Sort the names.",
  );
});

void test("what a subagent did reads as a conversation, and says what was left out of it", () => {
  const { rows } = parse(
    [
      { type: "user", message: { content: "Look for the tables." } },
      { type: "githost", left_out: 3 * 1024 * 1024 },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Found." }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "SubagentHandback",
              input: { message: "They're in **src/tides**." },
            },
          ],
        },
      },
    ]
      .map((o) => `${line(o)}\n`)
      .join(""),
  );
  assert.deepEqual(
    rows.map((r) => ("text" in r ? [r.kind, r.text] : [r.kind])),
    [
      ["told", "Look for the tables."],
      ["note", "This is too long to keep whole: 3.1 MB is left out here."],
      ["said", "Found."],
      // Its answer to whoever started it, which it gives with a call.
      ["said", "They're in **src/tides**."],
    ],
  );
});

void test("an ended session is all there once its computer closed it", () => {
  const all = "The session has ended. This is all of it.";
  assert.equal(endedWords(true, T0, false, T0 + 1), all);
  assert.equal(
    endedWords(true, T0, true, T0 + 1),
    "The session has ended. That's the end of it.",
  );
  // Its last may still be on the way.
  assert.equal(
    endedWords(false, T0, false, T0 + 60_000),
    "The session has ended.",
  );
  assert.equal(
    endedWords(false, T0, false, T0 + 3600_000),
    "The session has ended. The end of the conversation may not have reached githost.",
  );
});

void test("a step its person said no to was refused, and one that broke has failed", () => {
  const ended = (result: string | null, error = true, name = "Bash") =>
    endedAs({ name, error, result });
  assert.equal(ended("pushed", false), null);
  assert.equal(ended(null, false), null);
  assert.equal(ended("Exit code 1\nfatal: not a git repository"), "failed");
  const no =
    "Your person said no to this on githost, so none of it was done. They wrote:\nNot 2019.";
  assert.equal(ended(no), "refused");
  assert.equal(
    ended(
      "Your person said no to this on githost, and gave no reason. None of it was done.",
    ),
    "refused",
  );
  const there =
    "The user doesn't want to proceed with this tool use. The tool use was rejected";
  assert.equal(ended(there), "refused");
  // A command that printed those words ran.
  assert.equal(ended(`Exit code 1\n${no}`), "failed");
  assert.equal(ended(no, false), null);
  // A question of its own wasn't refused: nobody answered it.
  assert.equal(
    ended(
      "Your person closed this question on githost without answering it. Go on with your best guess, and say what you assumed.",
      true,
      "AskUserQuestion",
    ),
    "unanswered",
  );
  assert.equal(ended(there, true, "AskUserQuestion"), "unanswered");
});

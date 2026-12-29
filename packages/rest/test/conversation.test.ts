// A session's conversation for whoever has little room (conversation.ts): newest first, short, a place on each row to
// come back to, a search, a row opened whole, and nothing cut without saying so.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptPage } from "@githost/auth/session";
import { HttpError } from "@githost/lib/http-error";
import {
  type Asked,
  BOUNDS,
  conversation,
  type Read,
  readIn,
} from "../src/conversation.ts";

const T0 = Date.UTC(2026, 11, 28, 9, 0);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();

let minute = 0;
const line = (o: object) =>
  JSON.stringify({ timestamp: iso(minute++), ...o }) + "\n";
const said = (text: string) =>
  line({ type: "assistant", message: { content: [{ type: "text", text }] } });
const called = (id: string, command: string) =>
  line({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
    },
  });
const answered = (id: string, content: string, is_error = false) =>
  line({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, content, is_error }],
    },
  });

/** githost's copy as auth pages it, `page` bytes at a time (transcript-ops.ts readTranscript), and what was asked of it. */
function copyOf(text: string, page = 1 << 20) {
  const asked: unknown[] = [];
  const read: Read = (at) => {
    asked.push(at);
    const back =
      "latest" in at ? text.length : "before" in at ? at.before : null;
    if (back !== null) {
      const from = Math.max(0, back - page);
      const start = from === 0 ? 0 : text.indexOf("\n", from) + 1;
      return answer(start, back);
    }
    const from = "from" in at ? at.from : 0;
    return answer(from, Math.min(text.length, from + page));
  };
  const answer = (from: number, to: number): Promise<TranscriptPage> =>
    Promise.resolve({
      from,
      text: text.slice(from, to),
      next: to < text.length ? to : null,
      before: from > 0 ? from : null,
      final: false,
      pluginOld: false,
    });
  return { read, asked };
}

interface Got {
  readonly rows: readonly Record<string, unknown>[];
  readonly earlier: { before: number; rows?: number; more: boolean } | null;
  readonly later: { from: number; more: boolean };
}
/** As whoever asked has it: in JSON. */
const answerTo = async (read: Read, asked: Asked): Promise<unknown> =>
  JSON.parse(JSON.stringify(await conversation(read, asked)));
const get = async (read: Read, asked: Asked = {}) =>
  (await answerTo(read, asked)) as Got;

const words = (n: number, each = 100) =>
  Array.from({ length: n }, (_, i) =>
    said("step " + String(i) + " " + "x".repeat(each)),
  ).join("");

void test("starts with the newest rows, says how many are before them, and reads back to the start without a gap", async () => {
  const text = words(100);
  const { read } = copyOf(text);
  const seen: string[] = [];
  let page = await get(read);
  assert.equal(page.rows.length, 30);
  assert.deepEqual(page.earlier?.rows, 70);
  assert.deepEqual(page.later, { from: text.length, more: false });
  for (;;) {
    seen.unshift(
      ...page.rows.map((r) => String(r["text"]).split(" ")[1] ?? ""),
    );
    if (page.earlier === null) break;
    page = await get(read, { before: page.earlier.before });
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 100 }, (_, i) => String(i)),
  );
});

void test("a page is short: long words are cut, say how long they were, and open whole by their place", async () => {
  const long = "a".repeat(6_000) + " the end";
  const { read } = copyOf(said("before") + said(long) + said("after"));
  const page = await get(read);
  const row = page.rows[1] ?? {};
  assert.equal(String(row["text"]).length, 2_001);
  assert.deepEqual(row["cut"], { text: long.length });
  const whole = (await answerTo(read, {
    open: row["place"] as number,
  })) as Record<"before_it" | "rows" | "after_it", Got["rows"]>;
  const texts = (rows: Got["rows"]) => rows.map((r) => r["text"]);
  assert.deepEqual(texts(whole.rows), [long]);
  assert.equal("cut" in (whole.rows[0] ?? {}), false);
  assert.deepEqual(texts(whole.before_it), ["before"]);
  assert.deepEqual(texts(whole.after_it), ["after"]);
  // Many long ones make fewer rows, one at least.
  const many = await get(copyOf(words(40, 1_900)).read);
  assert.ok(many.rows.length >= 1 && many.rows.length < 8);
});

void test("a call is one row with the start of its answer: refused, failed, and with none yet", async () => {
  const text =
    called("t1", "git push") +
    answered(
      "t1",
      "The user doesn't want to proceed with this tool use. No.",
      true,
    ) +
    called("t2", "npm test") +
    answered("t2", "y".repeat(5_000), true) +
    called("t3", "sleep 60");
  const page = await get(copyOf(text).read);
  assert.deepEqual(
    page.rows.map((r) => [r["with"], r["ended"], r["no_answer"]]),
    [
      ["git push", "refused", undefined],
      ["npm test", "failed", undefined],
      ["sleep 60", undefined, "none yet"],
    ],
  );
  assert.deepEqual(page.rows[1]?.["cut"], { answer: 5_000 });
});

void test("a call whose answer is after the page says so, rather than that it has none", async () => {
  const text = called("t1", "ls") + answered("t1", "a.txt") + said("done");
  const { read } = copyOf(text);
  const answer = text.indexOf("\n") + 1;
  const before = await get(read, { before: answer });
  assert.equal(before.rows[0]?.["no_answer"], "after this page");
  // Followed from there, its answer comes by itself.
  const on = await get(read, { from: answer });
  assert.deepEqual(
    on.rows.map((r) => [r["kind"], r["answer"] ?? r["text"]]),
    [
      ["answer", "a.txt"],
      ["said", "done"],
    ],
  );
});

void test("following a live session from `later` gives only what's new", async () => {
  const first = words(3);
  const page = await get(copyOf(first).read);
  const { read } = copyOf(first + said("new"));
  const on = await get(read, { from: page.later.from });
  assert.deepEqual(
    on.rows.map((r) => r["text"]),
    ["new"],
  );
  const none = await get(read, { from: on.later.from });
  assert.deepEqual([none.rows, none.later], [[], on.later]);
});

void test("a line's words and its call stay on one page, so reading back skips neither", async () => {
  const both = (i: number) =>
    line({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "words " + String(i) },
          { type: "tool_use", id: "t" + String(i), name: "Bash", input: {} },
        ],
      },
    });
  const { read } = copyOf(
    Array.from({ length: 7 }, (_, i) => both(i)).join(""),
  );
  let rows = 0;
  let hits = 0;
  for (let before: number | undefined; ;) {
    const page = await get(read, { limit: 3, before });
    rows += page.rows.length;
    if (page.earlier === null) break;
    before = page.earlier.before;
  }
  assert.equal(rows, 14);
  const many = copyOf(Array.from({ length: 30 }, (_, i) => both(i)).join(""));
  for (let before: number | undefined; ;) {
    const got = (await conversation(many.read, { find: "words", before })) as {
      readonly found: readonly unknown[];
      readonly earlier: { readonly before: number } | null;
    };
    hits += got.found.length;
    if (got.earlier === null) break;
    before = got.earlier.before;
  }
  assert.equal(hits, 30);
});

void test("reads from a moment on", async () => {
  minute = 0;
  const { read } = copyOf(words(10, 1));
  const page = await get(read, { at: T0 + 7 * 60_000 });
  assert.deepEqual(
    page.rows.map((r) => r["at"]),
    [7, 8, 9].map((m) => iso(m).replace(".000Z", "Z")),
  );
});

void test("reads on where the page at a moment ends before it, once", async () => {
  minute = 0;
  const { read, asked } = copyOf(words(10, 1));
  // As auth answers a moment that's past the pieces it had left to read: from a little before, and not so far.
  const short: Read = async (at) => {
    if (!("at" in at)) return await read(at);
    const page = await read({ from: 0 });
    const next = page.text.indexOf("\n", page.text.length / 2) + 1;
    return { ...page, text: page.text.slice(0, next), next };
  };
  const page = await get(short, { at: T0 + 7 * 60_000 });
  assert.deepEqual(
    page.rows.map((r) => r["at"]),
    [7, 8, 9].map((m) => iso(m).replace(".000Z", "Z")),
  );
  assert.equal(page.earlier?.more, true);
  assert.equal(asked.length, 2);
});

void test("find looks in words, commands and answers, newest first, and each hit opens", async () => {
  const text =
    said("Nothing about the Tide here yet") +
    called("t1", "grep -r tides src") +
    answered("t1", "src/a.ts: const TIDE = 1;") +
    said("unrelated");
  const { read } = copyOf(text);
  const got = (await conversation(read, { find: "tide" })) as {
    readonly found: readonly Record<string, unknown>[];
    readonly earlier: unknown;
  };
  assert.deepEqual(
    got.found.map((h) => [h["kind"], h["in"]]),
    [
      ["tool", "with"],
      ["said", "text"],
    ],
  );
  assert.equal(got.earlier, null);
  const opened = await get(read, {
    open: got.found[0]?.["place"] as number,
  });
  assert.match(String(opened.rows[0]?.["answer"]), /TIDE = 1/);
});

void test("a search reads back only so far, says where it got to, and goes on from there", async () => {
  const text = said("needle") + words(100);
  const { read, asked } = copyOf(text, 2_000);
  let from: number | undefined;
  let hits = 0;
  let calls = 0;
  for (; calls < 50; calls++) {
    asked.length = 0;
    const got = (await conversation(read, {
      find: "needle",
      before: from,
    })) as {
      readonly found: readonly unknown[];
      readonly searched_back_to: string | null;
      readonly earlier: { readonly before: number } | null;
    };
    assert.ok(asked.length <= BOUNDS.conversation);
    assert.notEqual(got.searched_back_to, null);
    hits += got.found.length;
    if (got.earlier === null) break;
    from = got.earlier.before;
  }
  assert.equal(hits, 1);
  assert.ok(calls > 0);
});

void test("refuses two ways at once, a word too short, and a place where nothing starts", async () => {
  const { read } = copyOf(words(3));
  for (const asked of [
    { before: 1, from: 2 },
    { find: "x" },
    { open: 5 },
  ] satisfies Asked[])
    await assert.rejects(
      conversation(read, asked),
      (e) => e instanceof HttpError && e.status === 422,
      JSON.stringify(asked),
    );
});

void test("a conversation nothing is kept of is empty, not an error", async () => {
  const page = await get(copyOf("").read);
  assert.deepEqual([page.rows, page.earlier], [[], null]);
});

void test("a call that started a subagent names it, and what it did reads the same way, by bytes", async () => {
  const text =
    line({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_9",
            name: "Agent",
            input: { description: "Read the tide tables" },
          },
        ],
      },
    }) + answered("toolu_9", "Read them.");
  const page = await get(copyOf(text).read);
  assert.equal(page.rows[0]?.["subagent"], "toolu_9");
  // Two bytes a letter: a place is a byte, not a character.
  const did = readIn(said("é".repeat(50)) + said("High at noon"));
  const inside = await get(did);
  const last = inside.rows[1] ?? {};
  assert.equal(last["text"], "High at noon");
  const opened = await get(did, { open: last["place"] as number });
  assert.equal(opened.rows[0]?.["text"], "High at noon");
  const before = await get(did, { before: last["place"] as number });
  assert.equal(before.rows.length, 1);
});

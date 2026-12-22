// Home's Ready for you from GET /user/ready (lib/home/ready.ts, githost#386): each ask says what it is
// and opens where it's answered, in the order it came, and the rest are offered without a count.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadyGroupShape } from "@githost/rest/ready";
import {
  READY_SHOWN,
  readyOf,
  transcriptsWords,
} from "../src/lib/home/ready.ts";

const group = (
  kind: ReadyGroupShape["kind"],
  pages: readonly string[],
  more = false,
): ReadyGroupShape => ({
  kind,
  repository: {
    id: 7,
    full_name: "acme/shop",
    html_url: "https://githost.test/acme/shop",
    visibility: "public",
    archived: false,
  },
  asks: pages.map((page) => ({
    kind,
    reason: "mention",
    subject: {
      title: `About ${page}`,
      type: "PullRequest",
      url: null,
      html_url: `https://githost.test/acme/shop/${page}`,
    },
    ready_since: null,
    by: null,
    mention: null,
    read: false,
    asks: false,
  })),
  more,
});

void test("each ask says what it is, and opens where it's answered", () => {
  const { lines } = readyOf(
    {
      groups: [group("review", ["pull/3"]), group("mention", ["pull/4"])],
      more: false,
    },
    "ada",
  );
  assert.deepEqual(
    lines.map((l) => [l.act, l.words, l.repo, l.href]),
    [
      [
        "Review",
        "asks for your review",
        "acme/shop",
        "/acme/shop/pull/3/files",
      ],
      ["Open", "mentions you", "acme/shop", "/acme/shop/pull/4"],
    ],
  );
});

void test("one they've read, and still owe an answer, says it's read (githost#793)", () => {
  const g = group("review", ["pull/3", "pull/4"]);
  const { lines } = readyOf(
    {
      groups: [{ ...g, asks: g.asks.map((a, i) => ({ ...a, read: i === 1 })) }],
      more: false,
    },
    "ada",
  );
  assert.deepEqual(
    lines.map((l) => [l.href, l.read]),
    [
      ["/acme/shop/pull/3/files", false],
      ["/acme/shop/pull/4/files", true],
    ],
  );
});

void test("each ask says who asked, when that's known and it wasn't the reader", () => {
  const words = (kind: ReadyGroupShape["kind"], by: string | null) => {
    const g = group(kind, ["pull/3"]);
    const asks = g.asks.map((a) => ({ ...a, by }));
    return readyOf({ groups: [{ ...g, asks }], more: false }, "ada").lines[0]
      ?.words;
  };
  assert.equal(words("review", "mara"), "mara asks for your review");
  // An agent by its own name, as everywhere on Home.
  assert.equal(
    words("changes", "mara/scout"),
    "scout asked for changes on your pull request",
  );
  assert.equal(words("approved", "mara"), "mara approved your pull request");
  assert.equal(words("approval", "mara"), "a run to approve, from mara");
  assert.equal(
    words("changes", null),
    "changes requested on your pull request",
  );
  assert.equal(words("assigned", "ada"), "assigned to you");
});

void test("a mention whose words are shown isn't said to be theirs twice", () => {
  const g = group("mention", ["pull/4"]);
  const said = (quote: string | null, asks = false) =>
    readyOf(
      {
        groups: [
          {
            ...g,
            asks: g.asks.map((a) => ({
              ...a,
              by: "mara",
              asks,
              mention: quote === null ? null : { author: "mara", quote },
            })),
          },
        ],
        more: false,
      },
      "ada",
    ).lines[0]?.words;
  assert.equal(said("@ada look"), "mentions you");
  assert.equal(said(null), "mara mentions you");
  // One who said they can't go on without an answer says so.
  assert.equal(said("@ada look", true), "needs your answer");
  assert.equal(said(null, true), "mara needs your answer");
});

void test("more is said wherever more waits, and never how many", () => {
  const one = [group("review", ["pull/3"])];
  assert.equal(readyOf({ groups: one, more: false }, "ada").more, false);
  assert.equal(readyOf({ groups: one, more: true }, "ada").more, true);
  assert.equal(
    readyOf({ groups: [group("review", ["pull/3"], true)], more: false }, "ada")
      .more,
    true,
  );
});

void test("what's gone wrong is Home's first part, never a line here", () => {
  const { lines } = readyOf(
    {
      groups: [group("failed", ["x"]), group("build", ["actions/runs/1"])],
      more: false,
    },
    "ada",
  );
  assert.deepEqual(lines, []);
});

void test("an ask whose repository couldn't be checked is said as unread, never an empty line", () => {
  const g = group("mention", ["pull/4"]);
  const got = readyOf(
    {
      groups: [
        {
          ...g,
          repository: null,
          asks: g.asks.map((a) => ({
            ...a,
            subject: { ...a.subject, title: "" },
          })),
        },
      ],
      more: false,
    },
    "ada",
  );
  assert.deepEqual([got.lines, got.partial], [[], true]);
});

void test("a computer's question names the computer, never leaving a pronoun to resolve", () => {
  assert.equal(
    transcriptsWords("Transcripts from Ada's laptop"),
    "Agents' transcripts stay on Ada's laptop until you choose whether they come to githost.",
  );
  assert.equal(
    transcriptsWords("Something else"),
    "Agents' transcripts stay on this computer until you choose whether they come to githost.",
  );
});

void test("computers with one name are one line that says how many, where the first stood (githost#793)", () => {
  const g = group("transcripts", ["c/1", "c/2", "c/3"]);
  const named = (i: number) =>
    `Transcripts from ${i === 1 ? "Ada's desktop" : "Ada's laptop"}`;
  const { lines, more } = readyOf(
    {
      groups: [
        {
          ...g,
          asks: g.asks.map((a, i) => ({
            ...a,
            subject: { ...a.subject, title: named(i) },
          })),
        },
        // Two reviews of one title are two pull requests, so they stay two.
        group("review", ["pull/3", "pull/3"]),
      ],
      more: false,
    },
    "ada",
  );
  assert.deepEqual(
    lines.map((l) => l.title),
    [named(0), named(1), "About pull/3", "About pull/3"],
  );
  assert.match(lines[0]!.words, /^2 computers have this name\./);
  assert.equal(lines[0]!.href, "/acme/shop/c/1");
  assert.equal(lines[1]!.words, transcriptsWords(named(1)));
  assert.equal(more, true);
});

void test("past what Home shows, the rest are offered", () => {
  const pages = Array.from({ length: 8 }, (_, i) => `issues/${String(i)}`);
  const read = readyOf(
    { groups: [group("mention", pages)], more: false },
    "ada",
  );
  assert.equal(read.lines.length, READY_SHOWN);
  assert.equal(read.more, true);
});

void test("the agents that wait for an answer are named from what they asked, shown or not, once each (githost#157)", () => {
  const g = group(
    "mention",
    Array.from({ length: 9 }, (_, i) => `issues/${String(i)}`),
  );
  const asked = (author: string, asks: boolean) => ({
    mention: { author, quote: "@ada which day?" },
    asks,
  });
  const by = [
    asked("lin", true),
    asked("ada/scout", false),
    asked("ada/tide", true),
    asked("ada/tide", true),
  ];
  const answer = (more: boolean) =>
    readyOf(
      {
        groups: [
          {
            ...g,
            asks: g.asks.map((a, i) =>
              i === 8
                ? { ...a, by: "harbor/ledger", asks: true }
                : { ...a, ...by[i] },
            ),
          },
        ],
        more,
      },
      "ada",
    );
  // A person who mentions the reader isn't an agent that waits, nor is an agent that only mentions them.
  assert.deepEqual(
    answer(false).asking.map((q) => [q.login, q.href]),
    [
      ["ada/tide", "/acme/shop/issues/2"],
      ["harbor/ledger", "/acme/shop/issues/8"],
    ],
  );
  assert.equal(answer(false).lines.length, READY_SHOWN);
  assert.equal(answer(false).whole, true);
  assert.equal(answer(true).whole, false);
});

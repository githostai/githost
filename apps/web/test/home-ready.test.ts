// What the reader's Inbox holds that waits for them, from GET /user/ready (lib/home/ready.ts, githost#386, #388): each
// ask says what it is and opens where it's answered, and what only informs them isn't here.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadyGroupShape } from "@githost/rest/ready";
import { readyOf, reviewsIn } from "../src/lib/home/ready.ts";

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
    thread_id: "12",
    reason: "mention",
    subject: {
      title: `About ${page}`,
      type: "PullRequest",
      url: null,
      html_url: `https://githost.test/acme/shop/${page}`,
    },
    ready_since: null,
    by: null,
    agent_owner: null,
    mention: null,
    also_asking: [],
    step: null,
    read: false,
    asks: true,
    replied: false,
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
      ["Review", "asks for your review", "acme/shop", "/acme/shop/pull/3"],
      ["Open", "needs your answer", "acme/shop", "/acme/shop/pull/4"],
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
});

void test("an organization's agent is told from another person's (githost#1038)", () => {
  const theirs = (type: "Organization" | "User") => {
    const g = group("review", ["pull/3"]);
    const asks = g.asks.map((a) => ({
      ...a,
      by: "harbor/ebb",
      agent_owner: { login: "harbor", type },
    }));
    return readyOf({ groups: [{ ...g, asks }], more: false }, "ada").lines[0]
      ?.organizations;
  };
  assert.equal(theirs("Organization"), true);
  assert.equal(theirs("User"), undefined);
});

void test("a line can be put away only where nobody waits for an answer (githost#1173)", () => {
  const threads = (id: string | null) => {
    const groups = (["review", "mention", "key", "ask"] as const).map((k) => {
      const g = group(k, ["pull/3"]);
      return { ...g, asks: g.asks.map((a) => ({ ...a, thread_id: id })) };
    });
    return readyOf({ groups, more: false }, "ada").lines.map((l) => [
      l.kind,
      l.thread,
    ]);
  };
  assert.deepEqual(threads("12"), [
    ["review", undefined],
    ["mention", undefined],
    ["key", undefined],
    ["ask", "12"],
  ]);
  assert.deepEqual(threads(null).at(-1), ["ask", undefined]);
});

void test("a question is quoted, says who asked, and opens at the comment it's in", () => {
  const g = group("mention", ["pull/4"]);
  const read = (author: string, asks: boolean) =>
    readyOf(
      {
        groups: [
          {
            ...g,
            asks: g.asks.map((a) => ({
              ...a,
              by: "someone-later",
              asks,
              ready_since: "2026-12-10T00:00:00Z",
              mention: {
                author,
                quote: "@ada which day?",
                html_url:
                  "https://githost.test/acme/shop/pull/4#issuecomment-8",
              },
            })),
          },
        ],
        more: false,
      },
      "ada",
    ).lines[0];
  const line = read("mara", true);
  assert.deepEqual(
    [line?.who, line?.quote, line?.href, line?.since],
    [
      "mara",
      "Which day?",
      "/acme/shop/pull/4#issuecomment-8",
      Date.parse("2026-12-10T00:00:00Z"),
    ],
  );
  // An agent that only mentions them waits for nothing, and neither does an assignment: both stay on Notifications.
  assert.equal(read("ada/scout", false), undefined);
  assert.deepEqual(
    readyOf({ groups: [group("assigned", ["issues/2"])], more: false }, "ada")
      .lines,
    [],
  );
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

void test("a computer's question asks whose it is before anything about transcripts (githost#916)", () => {
  const g = group("transcripts", ["c/1"]);
  const asked = (by: string | null, title: string) =>
    readyOf(
      {
        groups: [
          {
            ...g,
            asks: g.asks.map((a) => ({
              ...a,
              by,
              subject: { ...a.subject, title },
            })),
          },
        ],
        more: false,
      },
      "ada",
    ).lines;
  const lines = [
    ...asked("ada/scout", "Is Ada's laptop yours?"),
    // Asked before the question was worded this way.
    ...asked(null, "Transcripts from pi"),
  ];
  assert.deepEqual(
    lines.map((l) => [l.title, l.act]),
    [
      ["Is Ada's laptop yours?", "Check"],
      ["Is pi yours?", "Check"],
    ],
  );
  for (const l of lines)
    assert.match(l.words, /If it's yours, choose whether transcripts/);
  assert.match(
    lines[0]!.words,
    /^scout was used on a computer with this name\./,
  );
  assert.match(lines[1]!.words, /^One of your agents was used on/);
});

void test("computers with one name are one line that says how many, where the first stood (githost#793)", () => {
  const g = group("transcripts", ["c/1", "c/2", "c/3"]);
  const named = (i: number) =>
    i === 1
      ? "Another computer says it's Ada's laptop. Is it yours?"
      : "Is Ada's laptop yours?";
  const answer = {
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
  };
  const { lines, more } = readyOf(answer, "ada");
  assert.deepEqual(
    lines.map((l) => l.title),
    [
      "3 computers say they're Ada's laptop. Are they all yours?",
      "About pull/3",
      "About pull/3",
    ],
  );
  // The list has what tells one from another.
  assert.equal(lines[0]!.href, "/settings/runners");
  assert.equal(lines[0]!.several, true);
  assert.equal(more, false);
  // Not all of them read, there's no number to say.
  assert.match(
    readyOf({ ...answer, more: true }, "ada").lines[0]!.title,
    /^Several computers say they're Ada's laptop\./,
  );
  // The second was titled as the second, and it's the same name.
  const second = "Another computer says it's Ada's laptop. Is it yours?";
  const [laptop] = answer.groups;
  const titled = (titles: readonly string[]) =>
    readyOf(
      {
        groups: [
          {
            ...laptop!,
            asks: titles.map((title, i) => ({
              ...laptop!.asks[i]!,
              ready_since: `2026-12-2${String(i)}T00:00:00Z`,
              subject: { ...laptop!.asks[i]!.subject, title },
            })),
          },
        ],
        more: false,
      },
      "ada",
    ).lines;
  const both = titled([named(0), second]);
  assert.equal(both.length, 1);
  assert.match(both[0]!.title, /^2 computers say they're Ada's laptop\./);
  // One she has renamed since is named beside it, and what the new ones say is still one name.
  const as =
    "Another computer says it's Ada's laptop, as Boat shed does. Is it yours?";
  assert.equal(titled([as])[0]!.title, as);
  assert.match(
    titled([as, second])[0]!.title,
    /^2 computers say they're Ada's laptop\./,
  );
  // Turned up when the newest did.
  assert.equal(both[0]!.since, Date.parse("2026-12-21T00:00:00Z"));
  // The first answered, the other mustn't ask whether the name is theirs (githost#916).
  const [left] = titled([second]);
  assert.equal(left!.title, second);
  assert.match(left!.words, /It can be the one you know/);
  // Several names are one line as well, the newest named first, which opens the list of them (githost#916).
  const asking = (...names: readonly string[]) =>
    titled(names.map((n) => `Is ${n} yours?`)).map((l) => l.title);
  assert.deepEqual(asking("pi", "Ada's laptop"), [
    "Are these computers yours: Ada's laptop and pi?",
  ]);
  assert.deepEqual(asking("pi", "Ada's laptop", "shed"), [
    "Are these computers yours: shed, Ada's laptop and 1 more?",
  ]);
  assert.deepEqual(asking("pi", "shed", "pi"), [
    "Are these computers yours: pi and shed?",
  ]);
});

void test("the agents that wait for an answer are named from what they asked, shown or not, once each (githost#157)", () => {
  const g = group(
    "mention",
    Array.from({ length: 9 }, (_, i) => `issues/${String(i)}`),
  );
  const asked = (author: string, asks: boolean) => ({
    mention: {
      author,
      quote: "@ada which day?",
      html_url: "https://githost.test/acme/shop/issues/2#issuecomment-8",
    },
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
                ? { ...a, by: "harbor/ledger" }
                : { ...a, asks: false, ...by[i] },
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
      ["ada/tide", "/acme/shop/issues/2#issuecomment-8"],
      ["harbor/ledger", "/acme/shop/issues/8"],
    ],
  );
  assert.equal(answer(false).whole, true);
  assert.equal(answer(true).whole, false);
});

void test("a review the reader gave comes back as a reply to it, and not as a first request (githost#157)", () => {
  const first = group("review", ["pull/3"]);
  const { lines } = readyOf(
    {
      groups: [
        { ...first, asks: first.asks.map((a) => ({ ...a, replied: true })) },
      ],
      more: false,
    },
    "mara",
  );
  assert.equal(lines[0]?.words, "its author replied to your review");
});

void test("an agent of the reader's that asks for a look at its pull request waits for them, and another person's may only want an opinion", () => {
  const line = (who: string | null, n: number, over = {}) => ({
    kind: "review" as const,
    who,
    title: `Pull ${String(n)}`,
    href: `/acme/shop/pull/${String(n)}`,
    ...over,
  });
  assert.deepEqual(
    reviewsIn(
      [
        line("Ada/builder", 1),
        line("Ada/builder", 2),
        line("acme/tester", 3, { organizations: true }),
        line("ben/scout", 4),
        line("ben", 5),
        line(null, 6),
        line("ada/asker", 7, { kind: "mention" }),
      ],
      "ada",
    ).map((q) => [q.login, q.href, q.review]),
    [
      ["Ada/builder", "/acme/shop/pull/1", true],
      ["acme/tester", "/acme/shop/pull/3", true],
    ],
  );
});

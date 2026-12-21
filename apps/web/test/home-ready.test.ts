// Home's Ready for you from GET /user/ready (lib/home/ready.ts, githost#386): each ask says what it is
// and opens where it's answered, in the order it came, and the rest are offered without a count.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadyGroupShape } from "@githost/rest/ready";
import { readyOf, transcriptsWords } from "../src/lib/home/ready.ts";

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
    mention: null,
    said: null,
  })),
  more,
});

void test("each ask says what it is, and opens where it's answered", () => {
  const { lines } = readyOf({
    groups: [group("review", ["pull/3"]), group("mention", ["pull/4"])],
    more: false,
  });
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

void test("more is said wherever more waits, and never how many", () => {
  const one = [group("review", ["pull/3"])];
  assert.equal(readyOf({ groups: one, more: false }).more, false);
  assert.equal(readyOf({ groups: one, more: true }).more, true);
  assert.equal(
    readyOf({ groups: [group("review", ["pull/3"], true)], more: false }).more,
    true,
  );
});

void test("what's gone wrong is Home's first part, never a line here", () => {
  const { lines } = readyOf({
    groups: [group("failed", ["x"]), group("build", ["actions/runs/1"])],
    more: false,
  });
  assert.deepEqual(lines, []);
});

void test("an ask whose repository couldn't be checked is said as unread, never an empty line", () => {
  const g = group("mention", ["pull/4"]);
  const got = readyOf({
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
  });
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

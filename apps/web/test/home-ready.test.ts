// Home's Ready for you from the Inbox's GET /ready (lib/home/ready.ts, githost#386): what's gone wrong is
// left to Home's first part, a few are shown in the Inbox's order, the rest are offered without a count,
// and each opens the page where it's answered.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as InboxClient from "@githost/repo/inbox";
import { pageOfAsk, READY_SHOWN, readyOf } from "../src/lib/home/ready.ts";

const ask = (
  kind: InboxClient.AskKind,
  n: number,
  type: InboxClient.Subject["type"] = "PullRequest",
): InboxClient.ReadyAsk => ({
  kind,
  key: `7/${type}/${String(n)}`,
  repo: { repoId: 7, tenantId: 1, visibility: "public" },
  subject: {
    type,
    number: n,
    title: `Change ${String(n)}`,
    url: `/repos/7/${type === "Issue" ? "issues" : "pulls"}/${String(n)}`,
  },
  reason: kind === "review" ? "review_requested" : "mention",
});

const group = (
  kind: InboxClient.AskKind,
  ns: readonly number[],
  more = false,
): InboxClient.ReadyGroup => ({
  kind,
  repoId: 7,
  asks: ns.map((n) => ask(kind, n)),
  more,
});

void test("what's gone wrong is Home's first part, never a line here too", () => {
  const got = readyOf({
    groups: [group("failed", [1]), group("build", [2]), group("review", [3])],
    more: false,
  });
  assert.deepEqual(
    got.lines.map((l) => `${l.kind} #${String(l.number)}`),
    ["review #3"],
  );
  assert.equal(got.more, false);
});

void test("a few in the Inbox's order, and the rest offered without a count", () => {
  const got = readyOf({
    groups: [group("review", [1, 2, 3]), group("mention", [4, 5, 6, 7])],
    more: false,
  });
  assert.equal(got.lines.length, READY_SHOWN);
  assert.deepEqual(
    got.lines.map((l) => l.number),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(got.more, true);
  // More waiting in a group, or groups not read, is more too.
  assert.equal(
    readyOf({ groups: [group("review", [1], true)], more: false }).more,
    true,
  );
  assert.equal(
    readyOf({ groups: [group("review", [1])], more: true }).more,
    true,
  );
  // A gone-wrong group's more isn't this part's.
  assert.equal(
    readyOf({
      groups: [group("build", [1], true), group("review", [2])],
      more: false,
    }).more,
    false,
  );
});

void test("each opens where it's answered, by the repository's name now", () => {
  const [review, mention] = readyOf({
    groups: [group("review", [3]), group("mention", [4])],
    more: false,
  }).lines;
  assert.ok(review !== undefined && mention !== undefined);
  assert.equal(pageOfAsk(review, "acme/shop"), "/acme/shop/pull/3/files");
  assert.equal(pageOfAsk(mention, "acme/shop"), "/acme/shop/pull/4");
  // A repository the viewer no longer reads isn't offered.
  assert.equal(pageOfAsk(review, undefined), null);
});

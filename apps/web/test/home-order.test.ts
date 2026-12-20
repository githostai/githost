// Home's "What comes first" from a Project (lib/home/order.ts): its open items in the Project's own
// order, each with its Status by the Project's field, a draft leading to the Project, and what the
// viewer can't read left out.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Projects from "@githost/repo/projects";
import {
  moveWords,
  orderShared,
  sharedWords,
  stillDays,
  noOrder,
  onCard,
  type OrderCard,
  projectOrder,
} from "../src/lib/home/order-cards.ts";

const person = { id: 1, login: "ines", type: "User" as const };
const facts = (number: number, title: string, state: "open" | "closed") => ({
  repoId: 7,
  owner: "geo",
  repo: "orbit",
  number,
  isPull: false,
  title,
  body: "",
  state,
  stateReason: null,
  merged: false,
  type: null,
  author: person,
  assignees:
    number === 13
      ? [{ id: 2, login: "ines/builder-7", type: "Bot" as const }]
      : [],
  labels: [],
  milestone: null,
  parent: null,
  parentTitle: null,
  draft: false,
  linkedPulls: [],
  reviewers: [],
  subIssues: { total: 0, completed: 0 },
  createdAt: 1,
  updatedAt: 1,
  closedAt: state === "closed" ? 1 : null,
});
const item = (
  itemId: number,
  position: number,
  content: Projects.ItemContent,
  todo: boolean,
): Projects.ItemVal => ({
  itemId,
  content,
  creator: person,
  position,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  movedAt: null,
  values: todo ? [{ fieldId: 9, kind: "option", optionId: "t" }] : [],
});

function framed(
  rows: Projects.ItemVal[],
  after: string | null,
): Projects.FramedItems {
  return {
    project: {
      id: 41,
      ownerId: 3,
      ownerLogin: "geo",
      ownerType: "Organization",
      number: 2,
      title: "Reverse geocoding",
      shortDescription: null,
      readme: null,
      public: false,
      closedAt: null,
      template: false,
      status: null,
      creator: person,
      baseRole: "none",
      createdAt: 1,
      updatedAt: 1,
    },
    fields: [
      {
        fieldId: 9,
        name: "Status",
        dataType: "SINGLE_SELECT",
        position: 1,
        options: [{ id: "t", name: "Todo", color: "GRAY", description: "" }],
        iteration: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    page: { rows, total: rows.length, after },
    unasked: false,
  };
}

void test("a Project's first open items, in its order, with their Status and who's assigned", () => {
  const o = projectOrder(
    framed(
      [
        item(
          1,
          1,
          { type: "Issue", facts: facts(11, "Done already", "closed") },
          false,
        ),
        item(
          2,
          2,
          { type: "Issue", facts: facts(13, "Warm the tile cache", "open") },
          true,
        ),
        item(3, 3, { type: "Redacted" }, false),
        item(
          4,
          4,
          {
            type: "DraftIssue",
            draft: { title: "Price per thousand", body: "", assignees: [] },
          },
          false,
        ),
        item(
          5,
          5,
          { type: "Issue", facts: facts(15, "Radius past 2 km", "open") },
          false,
        ),
        item(
          6,
          6,
          { type: "Issue", facts: facts(17, "Billing cutover", "open") },
          false,
        ),
      ],
      null,
    ),
  );
  assert.ok(o !== undefined);
  assert.equal(o.name, "Reverse geocoding");
  assert.equal(o.href, "/orgs/geo/projects/2");
  assert.deepEqual(
    o.cards.map((c) => [c.title, c.state, c.href]),
    [
      ["Warm the tile cache", "Todo", "/geo/orbit/issues/13"],
      ["Price per thousand", undefined, "/orgs/geo/projects/2"],
      ["Radius past 2 km", undefined, "/geo/orbit/issues/15"],
    ],
  );
  assert.deepEqual(o.cards[0]?.assignees, ["ines/builder-7"]);
  // One more open past the three, and the page was the Project's whole.
  assert.equal(o.more, 1);
  // An agent whose words name #13 in geo/orbit is on the first card; a draft matches nobody.
  const said: Parameters<typeof onCard>[0] = {
    text: "",
    at: 1,
    issue: { repoId: 7, repo: "geo/orbit", number: 13 },
  };
  const first = o.cards.at(0);
  const second = o.cards.at(1);
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(onCard(said, first), true);
  assert.equal(onCard(said, second), false);
});

void test("a Project longer than the page read doesn't say how many more; one with nothing open is no order", () => {
  const long = projectOrder(
    framed(
      [
        item(
          2,
          2,
          { type: "Issue", facts: facts(13, "Warm the tile cache", "open") },
          false,
        ),
      ],
      "c1",
    ),
  );
  assert.equal(long?.more, undefined);
  assert.equal(
    projectOrder(
      framed(
        [
          item(
            1,
            1,
            { type: "Issue", facts: facts(11, "Done", "closed") },
            false,
          ),
        ],
        null,
      ),
    ),
    undefined,
  );
});

void test("with no order to show, it says which: no issue named, on no Project, or nothing open to see", () => {
  assert.deepEqual(noOrder([]), { why: "unnamed" });
  assert.deepEqual(
    noOrder([
      { repo: "geo/orbit", projects: 0 },
      { repo: "geo/tiles", projects: 0 },
    ]),
    { why: "no-project", repo: "geo/orbit" },
  );
  // On a Project that gave no cards: never told to make one, nor that there's one they can't open.
  assert.deepEqual(
    noOrder([
      { repo: "geo/orbit", projects: 0 },
      { repo: "geo/tiles", projects: 1 },
    ]),
    { why: "nothing-open" },
  );
});

void test("a card says whether it moved, and only what githost knows", () => {
  const DAY = 86_400_000;
  const now = 100 * DAY;
  const card = (c: Partial<OrderCard>): OrderCard => ({
    href: "/geo/orbit/issues/13",
    repoId: 7,
    number: 13,
    title: "Warm the tile cache",
    state: "Todo",
    movedAt: null,
    addedAt: now - 5 * DAY,
    assignees: [],
    ...c,
  });
  const words = (c: Partial<OrderCard>, nobody = true, seen?: number) =>
    moveWords(card(c), { now, seen, nobody });
  // Moved: since they last looked, or not for days. In between, nothing to say.
  const moved = now - 2.5 * DAY;
  assert.equal(words({ movedAt: moved }), "No change in 2 days");
  assert.equal(words({ movedAt: moved }, false), "No change in 2 days");
  assert.equal(
    words({ movedAt: moved }, true, now - 3 * DAY),
    "Moved since you last looked",
  );
  assert.equal(words({ movedAt: now - DAY }, true, now - 3600), undefined);
  // Never seen to move: only one nobody has begun says how long it's been there.
  assert.equal(words({}), "Added 5 days ago");
  assert.equal(words({ state: "To do" }), "Added 5 days ago");
  assert.equal(words({}, false), undefined);
  assert.equal(words({ state: "In Progress" }), undefined);
  assert.equal(words({ state: undefined }), undefined);
  assert.equal(words({ addedAt: now - DAY }), undefined);
});

void test("what every card of an order shares is said once, on its heading", () => {
  const DAY = 86_400_000;
  const now = 100 * DAY;
  const card = (movedAt: number | null): OrderCard => ({
    href: "/geo/orbit/issues/13",
    repoId: 7,
    number: 13,
    title: "Warm the tile cache",
    state: "Todo",
    movedAt,
    addedAt: now - 9 * DAY,
    assignees: [],
  });
  // Still: whole days without a change, not counting a move since they last looked.
  assert.equal(stillDays(card(now - 6.5 * DAY), { now, seen: undefined }), 6);
  assert.equal(stillDays(card(now - DAY), { now, seen: undefined }), undefined);
  assert.equal(stillDays(card(null), { now, seen: undefined }), undefined);
  assert.equal(
    stillDays(card(now - 6.5 * DAY), { now, seen: now - 7 * DAY }),
    undefined,
  );

  const shared = orderShared([
    { unowned: "known", still: 7 },
    { unowned: "known", still: 6 },
    { unowned: "known", still: 7 },
  ]);
  assert.deepEqual(shared, { unowned: "known", still: 6 });
  assert.equal(
    sharedWords(shared),
    "Nobody's on these, and none has moved in 6 days.",
  );
  // Where some agent Home didn't read may be on one, it says only what it knows: nobody's assigned.
  assert.equal(
    sharedWords(
      orderShared([
        { unowned: "known", still: 3 },
        { unowned: "unassigned", still: undefined },
      ]),
    ),
    "Nobody's assigned to these.",
  );
  // Someone on one card: the cards say who, and only the stillness is shared.
  assert.equal(
    sharedWords(
      orderShared([
        { unowned: false, still: 5 },
        { unowned: "known", still: 9 },
      ]),
    ),
    "None has moved in 5 days.",
  );
  assert.equal(
    sharedWords(
      orderShared([
        { unowned: false, still: undefined },
        { unowned: "known", still: 9 },
      ]),
    ),
    "",
  );
  // One card has nothing to share with.
  assert.deepEqual(orderShared([{ unowned: "known", still: 9 }]), {
    unowned: undefined,
    still: undefined,
  });
});

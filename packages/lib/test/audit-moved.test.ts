// An audit entry on another instance (src/audit-moved.ts): no id in it may name a stranger there, however
// many times the log is restored.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Audit from "../src/audit.ts";
import * as Moved from "../src/audit-moved.ts";

/** Every id plus 1000, so one that was missed shows. */
const past: Moved.To = (_kind, id) => id + 1000;

const entryOf = (def: Partial<Audit.Entry>): Audit.Entry => ({
  v: 1,
  act: "a1",
  at: 5,
  by: null,
  admin: false,
  through: null,
  from: null,
  what: "role",
  who: null,
  on: { kind: "repository", id: 7 },
  before: null,
  after: null,
  ...def,
});

void describe("entry", () => {
  void it("turns who did it, whose access it is and what it's to", () => {
    const moved = Moved.entry(
      entryOf({
        by: { kind: "agent", id: 1, owner: 2, chain: [3, 2] },
        through: { kind: "token", id: "t9", session: "s1" },
        who: { kind: "team", id: 4 },
        after: { role: "write", refs: ["main"], paths: null },
      }),
      past,
    );
    assert.deepEqual(
      moved,
      entryOf({
        by: { kind: "agent", id: 1001, owner: 1002, chain: [1003, 1002] },
        through: { kind: "token", id: "t9", session: "s1" },
        who: { kind: "team", id: 1004 },
        on: { kind: "repository", id: 1007 },
        after: { role: "write", refs: ["main"], paths: null },
      }),
    );
  });

  void it("turns a key's repository inside its text", () => {
    const moved = Moved.entry(
      entryOf({
        what: "key-use",
        who: { kind: "workflows", id: "r7" },
        on: { kind: "key", id: "r7.3" },
        after: { from: 8, givenBy: 9, givenAt: 9, until: null },
      }),
      past,
    );
    assert.deepEqual(moved.who, { kind: "workflows", id: "r1007" });
    assert.deepEqual(moved.on, { kind: "key", id: "r1007.3" });
    assert.deepEqual(moved.after, {
      from: 1008,
      givenBy: 1009,
      givenAt: 9,
      until: null,
    });
  });

  const states: readonly {
    readonly what: Audit.What;
    readonly was: Audit.State;
    readonly is: Audit.State;
  }[] = [
    {
      what: "repository",
      was: { state: "ready", ownerId: 3 },
      is: { state: "ready", ownerId: 1003 },
    },
    { what: "owner", was: { ownerId: 3 }, is: { ownerId: 1003 } },
    {
      what: "grant",
      was: { grant: { repos: [7, 8], expiresAt: 9 } },
      is: { grant: { repos: [1007, 1008], expiresAt: 9 } },
    },
    {
      what: "grant",
      was: { grant: { repos: "all" } },
      is: { grant: { repos: "all" } },
    },
    { what: "grant", was: { grant: null }, is: { grant: null } },
    {
      what: "token",
      was: { token: "t1", repositories: [7], madeBy: 3, agentsOrg: 4 },
      is: { token: "t1", repositories: [1007], madeBy: 1003, agentsOrg: 1004 },
    },
    {
      what: "key",
      was: { version: 2, savedBy: 3, saverHome: 4, restoredFrom: "r7.3" },
      is: { version: 2, savedBy: 1003, saverHome: 1004, restoredFrom: "r7.3" },
    },
    {
      what: "rule",
      was: { pattern: "main", rule: { bypass: [3], bypassTeams: [4] } },
      is: { pattern: "main", rule: { bypass: [1003], bypassTeams: [1004] } },
    },
    {
      what: "agent",
      was: { owner: 3, creator: 4, chain: [4, 3], retiredAt: 5 },
      is: { owner: 1003, creator: 1004, chain: [1004, 1003], retiredAt: 5 },
    },
    {
      what: "stop",
      was: { at: 5, by: 3, rank: "owner" },
      is: { at: 5, by: 1003, rank: "owner" },
    },
    { what: "creator", was: { creator: 3 }, is: { creator: 1003 } },
    {
      what: "export",
      was: { token: "t1", repository: 7 },
      is: { token: "t1", repository: 1007 },
    },
    {
      what: "export",
      was: { token: "t1", project: 6 },
      is: { token: "t1", project: 1006 },
    },
    {
      what: "webhook",
      was: { webhookId: 7, version: 1 },
      is: { webhookId: 7, version: 1 },
    },
  ];
  for (const { what, was, is } of states)
    void it(`turns a ${what}'s ${Object.keys(was).join(", ")}`, () => {
      const moved = Moved.entry(
        entryOf({ what, before: was, after: was }),
        past,
      );
      assert.deepEqual([moved.before, moved.after], [is, is]);
    });

  void it("is refused for something it has no list for", () => {
    const later = { ...entryOf({}), what: "later" } as unknown;
    assert.throws(() => Moved.entry(later as Audit.Entry, past), RangeError);
  });
});

void describe("absent", () => {
  void it("keeps the ids every instance shares", () => {
    for (const id of [0, -1, -2, -3]) assert.equal(Moved.absent(id), id);
  });

  void it("never has two ids meet, nor one name an account, over many restores", () => {
    let log = Array.from({ length: 300 }, (_, i) => i + 1);
    for (let restore = 0; restore < 12; restore++) {
      log = log.map((id) => Moved.absent(id) ?? assert.fail("too large"));
      // The instance between gives its own ids again, from 1, and loses some of those people too.
      log.push(...Array.from({ length: 300 }, (_, i) => i + 1));
      const all = new Set(log);
      assert.equal(all.size, log.length);
      assert.ok(log.slice(0, -300).every((id) => id < -100));
    }
  });

  void it("says so once an id is too large to hold", () => {
    assert.equal(Moved.absent(Number.MAX_SAFE_INTEGER), undefined);
  });
});

void describe("named and idsIn", () => {
  void it("turns the id a name is kept under", () => {
    assert.equal(Moved.named("account", "7", past), "1007");
    assert.equal(Moved.named("repository", "7", past), "1007");
    assert.equal(Moved.named("team", "7", past), "1007");
    assert.equal(Moved.named("key", "r7.3", past), "r1007.3");
    assert.equal(Moved.named("token", "7", past), "7");
  });

  void it("finds every id an entry holds, once", () => {
    const found = Moved.idsIn((to) =>
      Moved.entry(
        entryOf({
          what: "rule",
          by: { kind: "user", id: 3, owner: null, chain: [] },
          after: { rule: { bypass: [3, 5], bypassTeams: [4] } },
        }),
        to,
      ),
    );
    assert.deepEqual([...found.account], [3, 5]);
    assert.deepEqual([...found.team], [4]);
    assert.deepEqual([...found.repository], [7]);
    assert.deepEqual([...found.project], []);
  });
});

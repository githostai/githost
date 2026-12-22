// Issue dependencies over real DO SQL: linking and unlinking, the counts on both issues as blockers
// close and reopen, the rules (triage, not itself, a number that's there, the most each way), all
// or none, the timeline and Repo events on both ends, and who hears when the last blocker closes.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesDeps from "../src/issues/issues-deps.ts";
import * as IssuesDepsAway from "../src/issues/issues-deps-away.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import { ISSUES_ROUTES } from "../src/issues/issues-routes.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as Issues from "../src/issues/issues.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";
import { declared, rowsIn } from "./rows-of.ts";

const owner = acting(OWNER, "admin");
const reader = acting(PERSON, "read");

function open(access: Repo.ContextAccess, title: string): number {
  return IssuesOps.openIssue(
    access,
    owner,
    { create: { title }, mentions: [] },
    T0,
  ).number;
}

function change(
  access: Repo.ContextAccess,
  number: number,
  add: readonly number[],
  remove: readonly number[] = [],
  now = T0 + 1,
): Issues.Val {
  return IssuesDeps.changeBlockedBy(
    access,
    owner,
    number,
    { add, remove },
    now,
  );
}

function setState(
  access: Repo.ContextAccess,
  number: number,
  state: "open" | "closed",
): void {
  IssuesOps.editIssue(
    access,
    owner,
    { number, patch: { state }, mentions: [] },
    T0 + 5,
  );
}

const counts = (
  access: Repo.ContextAccess,
  number: number,
): Issues.DependencyCounts => IssuesOps.mustIssue(access, number).dependencies;

describe("issue dependencies", () => {
  it("links both ends, lists the latest first, and records it on each", async () => {
    const out = await withCollab((access) => {
      const [a, b, c] = [
        open(access, "a"),
        open(access, "b"),
        open(access, "c"),
      ];
      change(access, a, [b], [], T0 + 1);
      const after = change(access, a, [c], [], T0 + 2);
      const { sql, entity } = access.context;
      return {
        a,
        b,
        c,
        after,
        ofA: IssuesSql.selectDependencies(sql, entity.repoId, a),
        ofB: IssuesSql.selectDependencies(sql, entity.repoId, b),
        whole: IssuesSql.selectDependencyIssues(
          sql,
          entity.repoId,
          a,
          "blocked_by",
          1,
          1,
        ).map((i) => i.number),
        types: eventTypes(access),
      };
    });
    expect(out.after.dependencies).toEqual({
      blockedBy: 2,
      blocking: 0,
      totalBlockedBy: 2,
      totalBlocking: 0,
    });
    expect(out.ofA.blockedBy.map((d) => [d.number, d.title])).toEqual([
      [out.c, "c"],
      [out.b, "b"],
    ]);
    expect(out.ofB.blocking.map((d) => d.number)).toEqual([out.a]);
    expect(out.whole).toEqual([out.b]);
    expect(out.types).toContain("issues.blocked_by_added");
    expect(out.types).toContain("issues.blocking_added");
  });

  it("is blocked only while a blocker is open, as blockers close, reopen and come off", async () => {
    const out = await withCollab((access) => {
      const [a, b] = [open(access, "a"), open(access, "b")];
      change(access, a, [b]);
      setState(access, b, "closed");
      const closed = counts(access, a);
      setState(access, b, "open");
      const reopened = counts(access, a);
      setState(access, a, "closed");
      const blocker = counts(access, b);
      setState(access, b, "closed");
      change(access, a, [], [b]);
      return {
        closed,
        reopened,
        blocker,
        after: [counts(access, a), counts(access, b)],
      };
    });
    expect(out.closed).toMatchObject({ blockedBy: 0, totalBlockedBy: 1 });
    expect(out.reopened).toMatchObject({ blockedBy: 1, totalBlockedBy: 1 });
    expect(out.blocker).toMatchObject({ blocking: 0, totalBlocking: 1 });
    expect(out.after).toEqual([Issues.NO_DEPENDENCIES, Issues.NO_DEPENDENCIES]);
  });

  it("changes nothing when linked twice, and all or none when one is refused", async () => {
    const out = await withCollab((access) => {
      const [a, b] = [open(access, "a"), open(access, "b")];
      change(access, a, [b]);
      const twice = change(access, a, [b]).dependencies.totalBlockedBy;
      const c = open(access, "c");
      const refused = [
        thrown(() => change(access, a, [c, a])),
        thrown(() => change(access, a, [c, 999])),
        thrown(() => change(access, a, [], [c])),
        thrown(() =>
          IssuesDeps.changeBlockedBy(
            access,
            reader,
            a,
            { add: [c], remove: [] },
            T0 + 3,
          ),
        ),
      ];
      return { twice, refused, after: counts(access, a).totalBlockedBy };
    });
    expect(out.twice).toBe(1);
    expect(out.refused).toMatchObject([
      { status: 422 },
      { status: 404 },
      { status: 404 },
      { status: 403 },
    ]);
    expect(out.after).toBe(1);
  });

  it("refuses a link that would make a loop, of two issues or through others, and says which", async () => {
    const out = await withCollab((access) => {
      const a = open(access, "a");
      const b = open(access, "b");
      const c = open(access, "c");
      const d = open(access, "d");
      change(access, a, [b]);
      change(access, b, [c]);
      return {
        two: thrown(() => change(access, b, [a])),
        three: thrown(() => change(access, c, [a])),
        // All or none: the one before it in the same change isn't made either.
        allOrNone: thrown(() => change(access, c, [d, a])),
        dAfter: counts(access, c).totalBlockedBy,
        // Beside a loop, not in one: linked.
        beside: change(access, d, [a]).dependencies.totalBlockedBy,
      };
    });
    expect(out.two.status).toBe(422);
    expect(out.two.message).toContain("would be a loop");
    expect(out.three.status).toBe(422);
    expect(out.three.message).toContain("through other issues");
    expect(out.allOrNone.status).toBe(422);
    expect(out.dAfter).toBe(0);
    expect(out.beside).toBe(1);
  });

  it("follows at most MAX_LOOP_WALK issues looking for a loop", async () => {
    const out = await withCollab((access) => {
      const walk = Issues.MAX_LOOP_WALK;
      const chain: number[] = [];
      for (let i = 0; i < walk + 2; i++) chain.push(open(access, String(i)));
      const { sql } = access.context;
      for (let i = 1; i < chain.length; i++)
        IssuesSql.insertDependency(sql, chain[i] ?? 0, chain[i - 1] ?? 0, T0);
      const first = chain[0] ?? 0;
      return {
        far: IssuesSql.blocksThrough(sql, first, chain.at(-1) ?? 0, walk),
        near: IssuesSql.blocksThrough(sql, first, chain[5] ?? 0, walk),
      };
    });
    expect(out).toEqual({ far: "unknown", near: "yes" });
  });

  it("holds at most MAX_DEPENDENCIES each way", async () => {
    const out = await withCollab((access) => {
      const a = open(access, "a");
      const others = Array.from(
        { length: Issues.MAX_DEPENDENCIES + 1 },
        (_, i) => open(access, "b" + String(i)),
      );
      const last = others.at(-1) ?? 0;
      change(access, a, others.slice(0, -1));
      for (const n of others.slice(0, -1)) change(access, n, [last]);
      return [
        thrown(() => change(access, a, [last])),
        thrown(() => change(access, open(access, "c"), [last])),
      ];
    });
    expect(out).toMatchObject([{ status: 422 }, { status: 422 }]);
  });
});

/** An issues/unblocked message as the queue holds it, read back field by field. */
function unblockedMessage(payload: string): IssuesDeps.UnblockedMessage {
  const v: unknown = JSON.parse(payload);
  const get = (k: string): unknown =>
    typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
  const by = get("by");
  const actor = get("actor");
  const numbers = get("numbers");
  const accountId: unknown =
    typeof actor === "object" && actor !== null
      ? Reflect.get(actor, "accountId")
      : undefined;
  if (
    typeof by !== "number" ||
    !Array.isArray(numbers) ||
    typeof accountId !== "number"
  )
    throw new Error("not an issues/unblocked message: " + payload);
  const all: readonly unknown[] = numbers;
  return {
    type: "issues/unblocked",
    by,
    actor: { accountId, ownerId: null },
    numbers: all.filter((n) => typeof n === "number"),
    ...(get("how") === "unlinked" ? { how: "unlinked" as const } : {}),
  };
}

/** Run the queued issues/unblocked steps, as the queue would, oldest first: how many ran. */
function drainUnblocked(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  let ran = 0;
  for (;;) {
    const [next] = sql
      .exec<{ messageId: number; payload: string }>(
        "SELECT messageId, payload FROM actor_queue WHERE type = 'issues/unblocked' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    if (next === undefined) return ran;
    sql.exec("DELETE FROM actor_queue WHERE messageId = ?", next.messageId);
    IssuesDeps.unblockedStep(access, unblockedMessage(next.payload), T0 + 9);
    ran += 1;
  }
}

/** What one event put on the outbox as notifications: each account told, with its delivery. */
interface Heard {
  readonly type: string;
  readonly subject: string;
  readonly told: readonly {
    readonly to: string;
    readonly reason: Inbox.Reason | null;
    readonly look: boolean;
    readonly now: Readonly<Record<string, string>>;
  }[];
}

/** Record each event after `after` against a fake outbox, as the notify recorder does at ingest. */
function heard(access: Repo.ContextAccess, after: number): Heard[] {
  return EventsSql.selectAfter(access.context.sql, after, 200).map((event) => {
    const told: Heard["told"][number][] = [];
    NotifyRecord.record(access.context, event, {
      put: (to, item) => {
        if (item.type === "inbox/delivery")
          told.push({
            to,
            reason: item.delivery.reason,
            look: item.delivery.look,
            now: item.delivery.state?.now ?? {},
          });
      },
    });
    return { type: event.type, subject: event.subject.id, told };
  });
}

/** Close `number`, run what that queued, and say what was heard of each issue it unblocked. */
function closeAndHear(access: Repo.ContextAccess, number: number): Heard[] {
  const before = EventsSql.lastSeq(access.context.sql);
  setState(access, number, "closed");
  drainUnblocked(access);
  return heard(access, before).filter((e) => e.type === "issues.unblocked");
}

describe("an issue unblocked (githost#640)", () => {
  it("tells its assignee once its last blocker closes, naming it, and its subscribers when it has none", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Ship it", assignees: [AGENT] }, mentions: [] },
        T0,
      ).number;
      // Subscribed, not assigned: hears only while nobody is assigned.
      IssuesSql.watchIssue(sql, a, PERSON, true, T0);
      const [b, c] = [open(access, "b"), open(access, "c")];
      change(access, a, [b, c]);
      const afterB = closeAndHear(access, b);
      const afterC = closeAndHear(access, c);
      // Blocked again, and unblocked again: one more, for that close.
      setState(access, c, "open");
      const afterAgain = closeAndHear(access, c);
      // Closing what's already closed, with another reason, unblocks nothing.
      const reason = EventsSql.lastSeq(sql);
      IssuesOps.editIssue(
        access,
        owner,
        {
          number: c,
          patch: { state: "closed", stateReason: "not_planned" },
          mentions: [],
        },
        T0 + 6,
      );
      const afterReason = heard(access, reason).filter(
        (e) => e.type === "issues.unblocked",
      );
      // Nobody assigned: its subscribers hear, the agent still among them for having been assigned,
      // and not the closer, though they opened it.
      IssuesOps.editIssue(
        access,
        owner,
        { number: a, patch: { assignees: [] }, mentions: [] },
        T0 + 7,
      );
      setState(access, c, "open");
      const afterUnassigned = closeAndHear(access, c);
      return { a, c, afterB, afterC, afterAgain, afterReason, afterUnassigned };
    });
    expect(out.afterB).toEqual([]);
    const [one, ...more] = out.afterC;
    expect(more).toEqual([]);
    expect(one?.subject).toBe(String(out.a));
    // The assignee, as an assignment (so an agent asleep on it wakes); not the subscriber, nor
    // the closer, who gets no look at an issue they didn't open for it.
    expect(one?.told.map((t) => [t.to, t.reason, t.look])).toEqual([
      ["inbox:" + String(AGENT), "assign", false],
    ]);
    expect(JSON.parse(one?.told[0]?.now.unblocked ?? "null")).toMatchObject({
      number: out.c,
      how: "closed",
    });
    // Told again, with a value of its own, so it's news even to whoever read the first.
    expect(out.afterAgain).toHaveLength(1);
    expect(out.afterAgain[0]?.told[0]?.now.unblocked).not.toBe(
      one?.told[0]?.now.unblocked,
    );
    expect(out.afterReason).toEqual([]);
    const [alone, ...others] = out.afterUnassigned;
    expect(others).toEqual([]);
    expect(
      alone?.told
        .map((t) => [t.to, t.reason])
        .sort(([x], [y]) => String(x).localeCompare(String(y))),
    ).toEqual([
      ["inbox:" + String(PERSON), "manual"],
      ["inbox:" + String(AGENT), "comment"],
    ]);
  });

  it("tells its assignee when its last open blocker is unlinked, and nobody while another stays open (githost#640)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const a = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Ship it", assignees: [AGENT] }, mentions: [] },
        T0,
      ).number;
      const [b, c, d] = [
        open(access, "b"),
        open(access, "c"),
        open(access, "d"),
      ];
      change(access, a, [b, c, d]);
      setState(access, d, "closed");
      const unblockedAfter = (fn: () => void) => {
        const before = EventsSql.lastSeq(sql);
        fn();
        drainUnblocked(access);
        return heard(access, before).filter(
          (e) => e.type === "issues.unblocked",
        );
      };
      // c still open: nothing.
      const firstOff = unblockedAfter(() => change(access, a, [], [b]));
      // Taking off a closed one with the last open one: told once, naming the open one.
      const lastOff = unblockedAfter(() => change(access, a, [], [d, c]));
      // Taken off and another put on in one change: still blocked, nothing.
      change(access, a, [b]);
      const swapped = unblockedAfter(() => change(access, a, [c], [b]));
      return { c, firstOff, lastOff, swapped };
    });
    expect(out.firstOff).toEqual([]);
    expect(out.lastOff).toHaveLength(1);
    expect(out.lastOff[0]?.told.map((t) => [t.to, t.reason])).toEqual([
      ["inbox:" + String(AGENT), "assign"],
    ]);
    expect(
      JSON.parse(out.lastOff[0]?.told[0]?.now.unblocked ?? "null"),
    ).toMatchObject({ number: out.c, how: "unlinked" });
    expect(out.swapped).toEqual([]);
  });

  it("stops counting a deleted blocker, tells whoever it held up, and counts it again as it stands once it's back (githost#551)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const [work, blocker, other, below] = [
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title: "work", assignees: [PERSON] }, mentions: [] },
          T0,
        ).number,
        open(access, "secret blocker"),
        open(access, "other"),
        open(access, "below"),
      ];
      change(access, work, [blocker]);
      change(access, blocker, [below, other]);
      drainUnblocked(access);
      const was = [work, blocker, other, below].map((n) => counts(access, n));
      const before = EventsSql.lastSeq(sql);
      IssuesDelete.deleteIssue(access, owner, blocker, T0 + 10);
      drainUnblocked(access);
      const gone = {
        counts: [work, other, below].map((n) => counts(access, n)),
        listed: IssuesSql.selectDependencies(
          sql,
          access.context.entity.repoId,
          work,
        ).blockedBy,
        heard: heard(access, before).filter(
          (e) => e.type === "issues.unblocked",
        ),
      };
      // While it's away, one it waited on closes and another is deleted too.
      setState(access, below, "closed");
      IssuesDelete.deleteIssue(access, owner, other, T0 + 11);
      IssuesDelete.restoreIssue(access, owner, blocker, T0 + 12);
      const back = [work, blocker, below].map((n) => counts(access, n));
      IssuesDelete.restoreIssue(access, owner, other, T0 + 13);
      setState(access, below, "open");
      const all = [work, blocker, other, below].map((n) => counts(access, n));
      // Gone for good, its links go.
      IssuesDelete.deleteIssue(access, owner, blocker, T0 + 14);
      IssuesDelete.purgeIssue(access, blocker, T0 + 14);
      for (let i = 0; i < 20; i++) IssuesOps.sweep(access, T0 + 15);
      return {
        work,
        blocker,
        was,
        gone,
        back,
        all,
        links: sql.exec("SELECT * FROM issue_dependencies").toArray(),
      };
    });
    const by = (open: number, total: number) => ({
      blockedBy: open,
      totalBlockedBy: total,
    });
    const blocks = (open: number, total: number) => ({
      blocking: open,
      totalBlocking: total,
    });
    expect(out.gone.counts).toEqual([
      { ...by(0, 0), ...blocks(0, 0) },
      { ...by(0, 0), ...blocks(0, 0) },
      { ...by(0, 0), ...blocks(0, 0) },
    ]);
    expect(out.gone.listed).toEqual([]);
    expect(out.gone.heard).toMatchObject([
      { subject: String(out.work), told: [{ reason: "assign" }] },
    ]);
    expect(JSON.stringify(out.gone.heard)).toContain("unlinked");
    expect(JSON.stringify(out.gone.heard)).not.toContain("secret");
    expect(out.back).toEqual([
      { ...by(1, 1), ...blocks(0, 0) },
      { ...by(0, 1), ...blocks(1, 1) },
      { ...by(0, 0), ...blocks(1, 1) },
    ]);
    expect(out.all).toEqual(out.was);
    expect(out.links).toEqual([]);
  });

  it("tells nobody of an issue closed, or blocked again, since, nor of one still blocked from another repository", async () => {
    const out = await withCollab((access) => {
      const [a, b, d, e, f] = [
        open(access, "a"),
        open(access, "b"),
        open(access, "d"),
        open(access, "e"),
        open(access, "f"),
      ];
      for (const n of [a, d, e, f]) change(access, n, [b]);
      setState(access, a, "closed");
      // Still blocked by an open issue elsewhere (issues-deps-away.ts counts it here).
      IssuesDepsAway.addAway(
        access,
        owner,
        d,
        {
          side: "blocked_by",
          other: { repoId: OTHER, number: 9 },
          open: true,
          otherOwner: false,
        },
        T0 + 2,
      );
      const before = EventsSql.lastSeq(access.context.sql);
      setState(access, b, "closed");
      // Blocked again before the queue tells it.
      const g = open(access, "g");
      change(access, f, [g]);
      drainUnblocked(access);
      const told = heard(access, before)
        .filter((h) => h.type === "issues.unblocked")
        .map((h) => h.subject);
      return { e, told };
    });
    expect(out.told).toEqual([String(out.e)]);
  });

  it("closes an issue that unblocks MAX_DEPENDENCIES others within PATCH /issues/:number's rows, and tells them a page a step", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const blocker = open(access, "blocker");
      for (let n = 0; n < Issues.MAX_DEPENDENCIES; n++) {
        const number = IssuesOps.openIssue(
          access,
          owner,
          {
            create: {
              title: "blocked " + String(n),
              assignees: [AGENT, PERSON],
            },
            mentions: [],
          },
          T0,
        ).number;
        IssuesSql.watchIssue(sql, number, OTHER, true, T0);
        change(access, number, [blocker]);
      }
      // The same close with each still blocked by another: no message, so what the close itself costs.
      const other = open(access, "other");
      const still = open(access, "still");
      for (let n = 0; n < Issues.MAX_DEPENDENCIES; n++) {
        const number = IssuesOps.openIssue(
          access,
          owner,
          {
            create: { title: "kept " + String(n), assignees: [AGENT, PERSON] },
            mentions: [],
          },
          T0,
        ).number;
        change(access, number, [other, still]);
      }
      const blocked = await rowsIn(sql, () => {
        setState(access, other, "closed");
        return Promise.resolve();
      });
      const before = EventsSql.lastSeq(sql);
      const close = await rowsIn(sql, () => {
        setState(access, blocker, "closed");
        return Promise.resolve();
      });
      const steps: { read: number; written: number }[] = [];
      for (;;) {
        let ran = 0;
        steps.push(
          await rowsIn(sql, () => {
            const [next] = sql
              .exec<{ messageId: number; payload: string }>(
                "SELECT messageId, payload FROM actor_queue WHERE type = 'issues/unblocked' ORDER BY messageId LIMIT 1",
              )
              .toArray();
            if (next !== undefined) {
              sql.exec(
                "DELETE FROM actor_queue WHERE messageId = ?",
                next.messageId,
              );
              IssuesDeps.unblockedStep(
                access,
                unblockedMessage(next.payload),
                T0 + 9,
              );
              ran = 1;
            }
            return Promise.resolve();
          }),
        );
        if (ran === 0) break;
      }
      const told = heard(access, before).filter(
        (e) => e.type === "issues.unblocked",
      );
      return { blocked, close, steps: steps.slice(0, -1), told };
    });
    expect(out.told).toHaveLength(Issues.MAX_DEPENDENCIES);
    expect(out.steps).toHaveLength(
      Math.ceil(Issues.MAX_DEPENDENCIES / IssuesDeps.UNBLOCKED_PAGE),
    );
    const most = declared(ISSUES_ROUTES, "PATCH", "/issues/:number(\\d+)");
    expect(out.close.read).toBeLessThanOrEqual(most.read);
    expect(out.close.written).toBeLessThanOrEqual(most.written);
    // Telling them adds one queued message to the close, however many it unblocks.
    expect(out.close.read - out.blocked.read).toBeLessThanOrEqual(5);
    expect(out.close.written - out.blocked.written).toBeLessThanOrEqual(5);
    const step = IssuesDeps.unblockedPolicies["issues/unblocked"].rows;
    for (const s of out.steps) {
      expect(s.read).toBeLessThanOrEqual(step?.read ?? 0);
      expect(s.written).toBeLessThanOrEqual(step?.written ?? 0);
    }
  });
});

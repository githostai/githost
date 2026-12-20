// The subscriptions aspect: watching a repository, as GitHub's, over real DO SQL: the row, its Inbox
// copy on the outbox stream in the same transaction, and its watchers a page at a time.
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Record from "../src/events/record.ts";
import * as ReleasesSql from "../src/releases/releases-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyActor from "../src/notify/notify-actor.ts";
import * as SubscriptionsSql from "../src/subscriptions/subscriptions-sql.ts";
import * as SubscriptionsOps from "../src/subscriptions/subscriptions-ops.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const reader = (id: number) => acting(id, "read");

/** The repository at this visibility, its Tenant giving only `readers` a role. */
const seen = (
  access: Repo.ContextAccess,
  visibility: Repo.Context["entity"]["visibility"],
  readers: readonly number[],
): Repo.ContextAccess => ({
  ...access,
  context: {
    ...access.context,
    entity: { ...access.context.entity, visibility },
    ports: {
      ...access.context.ports,
      tenant: {
        ...access.context.ports.tenant,
        roles: async (_tenantId, body) => ({
          roles: body.repos.flatMap((repoId) =>
            body.accounts
              .filter((id) => readers.includes(id))
              .map((accountId) => ({
                repoId,
                accountId,
                role: "read" as const,
              })),
          ),
        }),
      },
    },
  },
});

/** What each Inbox was sent of the repository's watching, in order. */
const told = (access: Repo.ContextAccess): string[] =>
  ReplicationOps.pending(access.context)
    .filter((r) => r.dest.startsWith("inbox:"))
    .map((r) => {
      const e = JSON.parse(r.event) as { type: string; since: number };
      return (
        r.dest.slice("inbox:".length) +
        " " +
        e.type +
        " " +
        String(e.since - T0)
      );
    });

describe("watching a repository", () => {
  it("is the caller's own, kept from when it began, and copied to their Inbox each time they ask", async () => {
    await withCollab((access) => {
      const me = reader(PERSON);
      expect(SubscriptionsOps.read(access, me)).toEqual({
        subscribed: false,
        at: null,
      });
      SubscriptionsOps.subscribe(access, me, T0);
      expect(SubscriptionsOps.subscribe(access, me, T0 + 5)).toEqual({
        subscribed: true,
        at: T0,
      });
      expect(SubscriptionsOps.read(access, reader(OTHER)).subscribed).toBe(
        false,
      );
      SubscriptionsOps.unsubscribe(access, me, T0 + 9);
      // Stopping when not watching tells no one.
      SubscriptionsOps.unsubscribe(access, me, T0 + 10);
      expect(SubscriptionsOps.read(access, me).subscribed).toBe(false);
      expect(told(access)).toEqual([
        `${String(PERSON)} inbox/subscription-put 0`,
        `${String(PERSON)} inbox/subscription-put 0`,
        `${String(PERSON)} inbox/subscription-delete 9`,
      ]);
    });
  });

  it("a late delete leaves a watch begun since, and may come twice", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      SubscriptionsOps.subscribe(access, reader(PERSON), T0 + 5);
      expect(SubscriptionsSql.end(sql, PERSON, T0 + 4)).toBe(false);
      expect(SubscriptionsSql.selectAt(sql, PERSON)).toBe(T0 + 5);
      expect(SubscriptionsSql.end(sql, PERSON, T0 + 5)).toBe(true);
      expect(SubscriptionsSql.end(sql, PERSON, T0 + 5)).toBe(false);
    });
  });

  it("lists its watchers by account, a page at a time", async () => {
    await withCollab(async (world) => {
      const access = seen(world, "public", []);
      const ids = [PERSON, OTHER, AGENT].sort((a, b) => a - b);
      for (const id of ids) SubscriptionsOps.subscribe(access, reader(id), T0);
      const first = await SubscriptionsOps.list(access, {
        after: 0,
        limit: 2,
        skip: 0,
      });
      expect(first.subscribers.map((s) => s.accountId)).toEqual(
        ids.slice(0, 2),
      );
      expect(first.next).toBe(ids[1]);
      const rest = await SubscriptionsOps.list(access, {
        after: first.next ?? 0,
        limit: 2,
        skip: 0,
      });
      expect(rest.subscribers.map((s) => s.accountId)).toEqual(ids.slice(2));
      expect(rest.next).toBeNull();
    });
  });

  it("of a private repository, lists only the watchers who read it now", async () => {
    await withCollab(async (world) => {
      const access = seen(world, "private", [PERSON]);
      for (const id of [PERSON, OTHER])
        SubscriptionsOps.subscribe(access, reader(id), T0);
      const page = await SubscriptionsOps.list(access, {
        after: 0,
        limit: 100,
        skip: 0,
      });
      expect(page.subscribers.map((s) => s.accountId)).toEqual([PERSON]);
      // Kept: they're listed again once they read it again.
      expect(SubscriptionsOps.read(access, reader(OTHER)).subscribed).toBe(
        true,
      );
    });
  });
});

describe("how many watch a repository", () => {
  it("counts each watcher once, through watching again, stopping twice and coming back", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const count = () => SubscriptionsSql.count(sql);
      expect(count()).toBe(0);
      SubscriptionsOps.subscribe(access, reader(PERSON), T0);
      SubscriptionsOps.subscribe(access, reader(PERSON), T0 + 1);
      SubscriptionsOps.subscribe(access, reader(OTHER), T0 + 2);
      expect(count()).toBe(2);
      SubscriptionsOps.unsubscribe(access, reader(PERSON), T0 + 3);
      SubscriptionsOps.unsubscribe(access, reader(PERSON), T0 + 4);
      expect(count()).toBe(1);
      SubscriptionsOps.subscribe(access, reader(PERSON), T0 + 5);
      expect(count()).toBe(2);
      // As a restore puts rows in: one who watches counts, one who stopped doesn't.
      sql.exec(
        "INSERT INTO repo_subscriptions (account_id, at, ended) VALUES (900001, 1, NULL), (900002, 1, 2)",
      );
      expect(count()).toBe(3);
      // Counted again a page at a time, as a restore ends, whatever it was.
      sql.exec("UPDATE repo_subscription_count SET watching = 40");
      let after: string | null = null;
      for (;;) {
        const page = SubscriptionsSql.recountFrom(sql, after, 2);
        if (page.taken < 2) break;
        after = String(page.last);
      }
      expect(count()).toBe(3);
    });
  });
});

/** Run every watcher page queued, and those they queue: how many ran. */
async function runPages(access: Repo.ContextAccess): Promise<number> {
  let ran = 0;
  for (;;) {
    const [row] = access.context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'notify/watcher-page' AND messageId = (SELECT MIN(messageId) FROM actor_queue WHERE type = 'notify/watcher-page') RETURNING payload",
      )
      .toArray();
    if (row === undefined) return ran;
    ran++;
    await NotifyActor.receive(
      access,
      JSON.parse(row.payload) as NotifyActor.Message,
    );
  }
}

/** What each Inbox was sent since `skip` items, looks aside. */
function heard(
  access: Repo.ContextAccess,
  skip = 0,
): { readonly to: number; readonly d: Notify.DeliveryItem["delivery"] }[] {
  return ReplicationOps.pending(access.context)
    .slice(skip)
    .filter((r) => r.dest.startsWith("inbox:"))
    .flatMap((r) => {
      const e = JSON.parse(r.event) as Notify.OutboxItem;
      return e.type === "inbox/delivery" && !e.delivery.look
        ? [{ to: Number(r.dest.slice("inbox:".length)), d: e.delivery }]
        : [];
    });
}

const sent = (access: Repo.ContextAccess): number =>
  ReplicationOps.pending(access.context).length;

const owner = acting(OWNER, "admin");
const WATCHER = 400_001;

describe("what a repository's watchers hear", () => {
  it("is each issue opened, said on and closed, as `subscribed`, in their notifications only", async () => {
    await withCollab(async (access) => {
      SubscriptionsOps.subscribe(access, reader(WATCHER), T0);
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Cron" }, mentions: [] },
        T0 + 1,
      ).number;
      await runPages(access);
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "It ran twice.", mentions: [] },
        T0 + 2,
      );
      await runPages(access);
      const got = heard(access).filter((h) => h.to === WATCHER);
      expect(
        got.map(({ d }) => [d.reason, d.reach, d.involved, d.subject.number]),
      ).toEqual([
        ["subscribed", "list", null, n],
        ["subscribed", "list", null, n],
      ]);
      expect(JSON.stringify(got[1]?.d.state?.now)).toContain("It ran twice.");
    });
  });

  it("leaves out the actor, whoever the event already tells, and whoever unsubscribed from the issue", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = IssuesOps.openIssue(
        access,
        reader(PERSON),
        { create: { title: "Cron" }, mentions: [] },
        T0,
      ).number;
      IssuesSql.subscribe(sql, n, [AGENT], "comment", T0);
      IssuesSql.watchIssue(sql, n, OTHER, false, T0);
      // The actor, the author, a subscriber, one who unsubscribed, one mentioned, and only a watcher.
      for (const id of [OWNER, PERSON, AGENT, OTHER, 400_000, WATCHER])
        SubscriptionsOps.subscribe(access, reader(id), T0);
      await runPages(access);
      const before = sent(access);
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "@mona look.", mentions: [400_000] },
        T0 + 2,
      );
      await runPages(access);
      const got = heard(access, before).map((h) => [h.to, h.d.reason]);
      expect(got.toSorted((a, b) => Number(a[0]) - Number(b[0]))).toEqual(
        [
          [PERSON, "comment"],
          [AGENT, "comment"],
          [400_000, "mention"],
          [WATCHER, "subscribed"],
        ].toSorted((a, b) => Number(a[0]) - Number(b[0])),
      );
    });
  });

  it("says what an edited or deleted comment says now to whoever watched, stopped since or not", async () => {
    await withCollab(async (access) => {
      for (const id of [WATCHER, WATCHER + 1])
        SubscriptionsOps.subscribe(access, reader(id), T0);
      const n = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Cron" }, mentions: [] },
        T0,
      ).number;
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "A password.", mentions: [] },
        T0 + 1,
      );
      await runPages(access);
      SubscriptionsOps.unsubscribe(access, reader(WATCHER + 1), T0 + 2);
      const before = sent(access);
      IssuesOps.editComment(
        access,
        owner,
        { commentId, body: "Nothing here.", mentions: [] },
        T0 + 3,
      );
      await runPages(access);
      const got = heard(access, before).filter((h) => h.to >= WATCHER);
      expect(got.map((h) => [h.to, h.d.rewrite, h.d.reason])).toEqual([
        [WATCHER, true, null],
        [WATCHER + 1, true, null],
      ]);
      for (const h of got)
        expect(JSON.stringify(h.d.state?.now)).toContain("Nothing here.");
      // One who stopped hears nothing new.
      const then = sent(access);
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Done.", mentions: [] },
        T0 + 4,
      );
      await runPages(access);
      expect(
        heard(access, then)
          .filter((h) => h.to >= WATCHER)
          .map((h) => h.to),
      ).toEqual([WATCHER]);
    });
  });

  it("is each release published, by its name or its tag, and not one taken back before they're told", async () => {
    await withCollab(async (access) => {
      const { context } = access;
      const publish = (tag: string, name: string | null): number => {
        const { releaseId } = ReleasesSql.insert(context.sql, {
          repoId: context.entity.repoId,
          tag,
          target: "main",
          name,
          body: null,
          draft: false,
          prerelease: false,
          author: owner.actor,
          createdAt: T0,
          publishedAt: T0,
          latestAt: T0,
        });
        Record.event(
          context,
          {
            type: "releases.published",
            actor: Acts.actorOf(owner.act),
            subject: { kind: "release", id: String(releaseId) },
            payload: { releaseId, tag },
          },
          T0 + 1,
          { act: ActsSql.put(context.sql, owner.act) },
        );
        return releaseId;
      };
      for (const id of [OWNER, WATCHER])
        SubscriptionsOps.subscribe(access, reader(id), T0);
      await runPages(access);
      const before = sent(access);
      const first = publish("v1.0", "The first one");
      publish("app/v2+rc", "");
      ReleasesSql.remove(context.sql, publish("v3", null));
      await runPages(access);
      const url = "/repos/" + String(context.entity.repoId) + "/releases/tags/";
      expect(
        heard(access, before).map(({ to, d }) => [
          to,
          d.reason,
          d.reach,
          d.subject,
        ]),
      ).toEqual([
        [
          WATCHER,
          "subscribed",
          "list",
          {
            type: "Release",
            id: String(first),
            title: "The first one",
            url: url + "v1.0",
          },
        ],
        [
          WATCHER,
          "subscribed",
          "list",
          {
            type: "Release",
            id: String(first + 1),
            title: "app/v2+rc",
            url: url + "app/v2%2Brc",
          },
        ],
      ]);
    });
  });

  it("costs a comment nothing with no watchers, and one queued page with 150, each page a fixed turn", async () => {
    const costOf = async (watchers: number) =>
      withCollab(async (access) => {
        const { sql } = access.context;
        const n = IssuesOps.openIssue(
          access,
          owner,
          { create: { title: "Cron" }, mentions: [] },
          T0,
        ).number;
        for (let i = 0; i < watchers; i++)
          SubscriptionsSql.insert(sql, WATCHER + i, T0);
        const before = sent(access);
        const cursors: {
          readonly rowsRead: number;
          readonly rowsWritten: number;
        }[] = [];
        const exec = sql.exec.bind(sql);
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          const c = exec(query, ...bindings);
          cursors.push(c);
          return c;
        }) as typeof sql.exec;
        const cost = () => {
          const all = cursors.splice(0);
          return {
            read: all.reduce((a, c) => a + c.rowsRead, 0),
            written: all.reduce((a, c) => a + c.rowsWritten, 0),
          };
        };
        const pages: ReturnType<typeof cost>[] = [];
        let comment;
        try {
          IssuesOps.commentOn(
            access,
            owner,
            { number: n, body: "It ran twice.", mentions: [] },
            T0 + 1,
          );
          comment = cost();
          for (;;) {
            const [row] = exec<{ payload: string }>(
              "DELETE FROM actor_queue WHERE type = 'notify/watcher-page' RETURNING payload",
            ).toArray();
            if (row === undefined) break;
            await NotifyActor.receive(
              access,
              JSON.parse(row.payload) as NotifyActor.Message,
            );
            pages.push(cost());
          }
        } finally {
          sql.exec = exec;
        }
        const told = heard(access, before).map((h) => h.to);
        return { comment, pages, told };
      });
    const none = await costOf(0);
    const many = await costOf(150);
    console.log(
      `a comment, 0 watchers: ${JSON.stringify(none.comment)}; 150: ${JSON.stringify(many.comment)}, pages ${JSON.stringify(many.pages)}`,
    );
    expect(none.pages).toEqual([]);
    expect(none.told).toEqual([]);
    expect(many.pages).toHaveLength(2);
    expect(many.told).toHaveLength(150);
    expect(new Set(many.told).size).toBe(150);
    const declared = NotifyActor.policies["notify/watcher-page"].rows;
    for (const p of many.pages) {
      expect(p.read).toBeLessThanOrEqual(declared?.read ?? 0);
      expect(p.written).toBeLessThanOrEqual(declared?.written ?? 0);
    }
  });
});

// Cross-references (src/issues/issues-xref.ts): what a body's `#n` records here, what it names in
// other repositories, what a write enqueues, the resolve step's one directory batch and its
// per-target sends (a private repository's without its words), and the target's record of each
// source, once.
import { accountOf } from "../src/issues/outside.ts";
import noSourceTitles from "../migrations/issues/0031-no-source-titles.sql";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { describe, expect, it } from "vitest";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesRefs from "../src/issues/issues-refs.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as IssuesXref from "../src/issues/issues-xref.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import type * as CrossRefsPort from "../src/repo/cross-refs-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");

/** The queued messages of `type`, as enqueued. */
function payloads(access: Repo.ContextAccess, type: string): unknown[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r): unknown => JSON.parse(r.payload));
}

/** `access` with its repository's visibility and cross-references port replaced. */
function withPorts(
  access: Repo.ContextAccess,
  crossRefs: CrossRefsPort.Port,
  visibility: Repo.Val["visibility"] = "public",
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      entity: { ...context.entity, visibility },
      ports: { ...context.ports, crossRefs },
    },
  };
}

/** A port whose directory knows `ids`, and the calls it was asked to make. */
function fakePort(ids: Record<string, number>): {
  port: CrossRefsPort.Port;
  asked: string[][];
  told: [number, number, CrossRefsPort.Source][];
} {
  const asked: string[][] = [];
  const told: [number, number, CrossRefsPort.Source][] = [];
  return {
    asked,
    told,
    port: {
      repoIds: async (names) => {
        asked.push(names.map((n) => n.owner + "/" + n.name));
        const out = new Map<string, number>();
        for (const n of names) {
          const key = (n.owner + "/" + n.name).toLowerCase();
          const id = ids[key];
          if (id !== undefined) out.set(key, id);
        }
        return out;
      },
      tell: async (target, number, source) => {
        told.push([target, number, source]);
        return "told";
      },
      dropSubLink: async () => "gone",
      depLink: async () => "gone",
    },
  };
}

describe("cross-references: what a body names", () => {
  it("reads owner/name#n once each, in order, and not in a URL, a path or a word", () => {
    // One paragraph, so each carries all of it.
    const WHOLE =
      "See acme/api#12 and Acme/API#12, also octo-org/web.site#3. " +
      "Not https://example.com/acme/api#4, not a/b/c#5, not xacme/api#6x, not acme/api#0.";
    expect(IssuesRefs.crossRefsOf(WHOLE)).toEqual([
      {
        owner: "acme",
        name: "api",
        number: 12,
        sentence: WHOLE,
      },
      {
        owner: "octo-org",
        name: "web.site",
        number: 3,
        sentence: WHOLE,
      },
    ]);
  });

  it("keeps the paragraph that names each, on one line, so the reason before the reference comes with it", () => {
    // "The same goes for #1." is how people write: its paragraph says what goes.
    expect(
      IssuesRefs.ownRefsOf(
        "Notes from the run.\n\nThe cron runs twice, not once.\nThe same goes for #3. Another sentence.\n\nUnrelated.",
      ),
    ).toEqual([
      {
        number: 3,
        sentence:
          "The cron runs twice, not once. The same goes for #3. Another sentence.",
      },
    ]);
    // In a list, the item alone: the items beside it are other thoughts.
    expect(
      IssuesRefs.ownRefsOf(
        "Two problems:\n- The cron runs twice,\n  so #3 is wrong.\n- #4 is fine.",
      ),
    ).toEqual([
      { number: 3, sentence: "- The cron runs twice, so #3 is wrong." },
      { number: 4, sentence: "- #4 is fine." },
    ]);
  });

  it("past a few hundred characters, keeps the sentence before with the one that names it, else that one cut around it", () => {
    const filler = "Background that goes on for a while. ".repeat(12);
    const [two] = IssuesRefs.ownRefsOf(
      filler + "The cron runs twice. The same goes for #3. " + filler,
    );
    expect(two?.sentence).toBe("The cron runs twice. The same goes for #3.");
    const long = "x ".repeat(400) + "see #5 " + "y ".repeat(400);
    const [ref] = IssuesRefs.ownRefsOf(long);
    expect(ref?.sentence.length).toBeLessThanOrEqual(400);
    expect(ref?.sentence).toContain("see #5");
  });

  it("doesn't read references in code spans or fenced blocks", () => {
    expect(
      IssuesRefs.crossRefsOf(
        "In `acme/api#1`, and\n```\nacme/api#2\n```\nbut acme/api#3.",
      ),
    ).toMatchObject([{ owner: "acme", name: "api", number: 3 }]);
  });

  it("seeks a target's cross-references by source, not by reading every event", async () => {
    await withCollab((access) => {
      const plan = access.context.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT 1 FROM issue_events WHERE event = 'cross-referenced' AND number = ? " +
            "AND json_extract(data, '$.sourceRepoId') = ? AND json_extract(data, '$.sourceNumber') = ? LIMIT 1",
          1,
          2,
          3,
        )
        .toArray()
        .map((r) => r.detail);
      expect(plan.join("\n")).toMatch(/USING INDEX issue_events_xref/);
    });
  });

  it("names at most MAX_CROSS_REFS, 3", () => {
    const text = Array.from(
      { length: 15 },
      (_, i) => `acme/r${String(i)}#1`,
    ).join(" ");
    // MAX_CROSS_REFS: 3 other repositories per write.
    expect(IssuesRefs.crossRefsOf(text)).toHaveLength(3);
  });
});

describe("cross-references: out of a public repository", () => {
  it("enqueues one resolve for a public body, then one send per other repository found", async () => {
    const fake = fakePort({ "acme/api": 900, "acme/self": 1001 });
    await withCollab(async (plain) => {
      const access = withPorts(plain, fake.port);
      const issue = IssuesOps.openIssue(
        access,
        owner,
        {
          create: {
            title: "Wire it up",
            body: "Needs acme/api#7, acme/missing#2 and acme/self#1.",
          },
          mentions: [],
        },
        T0,
      );
      const out: IssuesXref.OutMessage = {
        type: "issues/xref-out",
        by: owner.actor,
        act: ActsSql.put(access.context.sql, owner.act),
        refs: [7, 2, 1].map((number, i) => ({
          owner: "acme",
          name: ["api", "missing", "self"][i] ?? "",
          number,
          sentence: "Needs acme/api#7, acme/missing#2 and acme/self#1.",
        })),
        source: { number: issue.number, title: "Wire it up", isPull: false },
      };
      expect(payloads(access, "issues/xref-out")).toEqual([out]);
      await IssuesXref.outStep(access.context, out, T0);
      // One directory batch for every name; this repository's own name sends nothing, and an issue
      // naming itself records nothing.
      expect(fake.asked).toEqual([["acme/api", "acme/missing", "acme/self"]]);
      const send: IssuesXref.SendMessage = {
        type: "issues/xref-send",
        target: 900,
        number: 7,
        source: {
          repoId: 1001,
          number: issue.number,
          isPull: false,
          said: {
            title: "Wire it up",
            sentence: "Needs acme/api#7, acme/missing#2 and acme/self#1.",
          },
          // A public source's writer goes with its words, so the target leaves them out of who hears it.
          by: owner.actor,
        },
      };
      expect(payloads(access, "issues/xref-send")).toEqual([send]);
      await IssuesXref.sendStep(access.context, send);
      expect(fake.told).toEqual([[900, 7, send.source]]);
    });
  });

  it("tells from comments and body edits too, and a private repository's without its words", async () => {
    const fake = fakePort({ "acme/api": 900 });
    await withCollab(async (plain) => {
      const access = withPorts(plain, fake.port);
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "T" }, mentions: [] },
        T0,
      );
      IssuesOps.commentOn(
        access,
        owner,
        { number: issue.number, body: "see acme/api#1", mentions: [] },
        T0,
      );
      IssuesOps.editIssue(
        access,
        owner,
        {
          number: issue.number,
          patch: { body: "now acme/api#2" },
          mentions: [],
        },
        T0,
      );
      expect(payloads(access, "issues/xref-out")).toMatchObject([
        { refs: [{ owner: "acme", name: "api", number: 1 }] },
        { refs: [{ owner: "acme", name: "api", number: 2 }] },
      ]);
      const hidden = withPorts(plain, fake.port, "private");
      IssuesOps.commentOn(
        hidden,
        owner,
        { number: issue.number, body: "private acme/api#3", mentions: [] },
        T0,
      );
      expect(payloads(hidden, "issues/xref-out")).toHaveLength(3);
      const out: IssuesXref.OutMessage = {
        type: "issues/xref-out",
        by: owner.actor,
        act: ActsSql.put(access.context.sql, owner.act),
        refs: [
          {
            owner: "acme",
            name: "api",
            number: 3,
            sentence: "private acme/api#3",
          },
        ],
        source: { number: issue.number, title: "T", isPull: false },
      };
      await IssuesXref.outStep(hidden.context, out, T0);
      // Which issue named it, and nothing it said.
      expect(payloads(hidden, "issues/xref-send")).toEqual([
        {
          type: "issues/xref-send",
          target: 900,
          number: 3,
          source: { repoId: 1001, number: issue.number, isPull: false },
        },
      ]);
    });
  });
});

describe("cross-references: an edit, out of a public repository and into the target", () => {
  it("sends what the edited and the deleted text say of each target it named, and the target tells who holds the line", async () => {
    const fake = fakePort({ "acme/api": 900 });
    await withCollab(async (plain) => {
      const access = withPorts(plain, fake.port);
      const { number } = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Wire it up" }, mentions: [] },
        T0,
      );
      const { commentId } = IssuesOps.commentOn(
        access,
        owner,
        { number, body: "The old secret breaks acme/api#7.", mentions: [] },
        T0,
      );
      const rewrites = (): IssuesXref.OutMessage[] =>
        payloads(access, "issues/xref-out").flatMap((m) =>
          typeof m === "object" && m !== null && "rewrite" in m
            ? [m as IssuesXref.OutMessage]
            : [],
        );
      IssuesOps.editComment(
        access,
        owner,
        { commentId, body: "Fine now: acme/api#7 works.", mentions: [] },
        T0 + 1,
      );
      IssuesOps.deleteComment(access, owner, commentId, T0 + 2);
      const [edited, deleted] = rewrites();
      expect(edited?.refs).toEqual([
        {
          owner: "acme",
          name: "api",
          number: 7,
          sentence: "Fine now: acme/api#7 works.",
        },
      ]);
      expect(deleted?.refs).toEqual([
        { owner: "acme", name: "api", number: 7, sentence: "" },
      ]);
      for (const m of [edited, deleted])
        if (m !== undefined) await IssuesXref.outStep(access.context, m, T0);
      const sends = payloads(access, "issues/xref-send").slice(-2);
      expect(sends).toEqual(
        ["Fine now: acme/api#7 works.", ""].map((sentence) => ({
          type: "issues/xref-send",
          target: 900,
          number: 7,
          source: {
            repoId: 1001,
            number,
            isPull: false,
            said: { title: "Wire it up", sentence },
            by: owner.actor,
            commentId,
            rewrite: true,
          },
        })),
      );
      // A private repository's lines hold none of its words: its edit sends nothing.
      const hidden = withPorts(plain, fake.port, "private");
      const before = payloads(hidden, "issues/xref-send").length;
      if (edited !== undefined)
        await IssuesXref.outStep(hidden.context, edited, T0);
      expect(payloads(hidden, "issues/xref-send")).toHaveLength(before);
    });
    // The target: one source named its issue, then its text was edited.
    await withCollab((access) => {
      const { sql } = access.context;
      const { number } = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "API" }, mentions: [] },
        T0,
      );
      IssuesSql.subscribe(sql, number, [AGENT], "status", T0);
      const source = (
        sentence: string,
        rewrite: boolean,
      ): CrossRefsPort.Source => ({
        repoId: 900,
        number: 7,
        isPull: false,
        said: { title: "Wire it up", sentence },
        commentId: 55,
        ...(rewrite ? { rewrite: true } : {}),
      });
      IssuesXref.received(
        access.context,
        number,
        source("Old words #1.", false),
        T0,
      );
      IssuesXref.received(
        access.context,
        number,
        source("New words.", true),
        T0 + 1,
      );
      // Recorded once: the edit records nothing.
      expect(
        sql
          .exec(
            "SELECT 1 FROM issue_events WHERE event = 'cross-referenced' AND number = ?",
            number,
          )
          .toArray(),
      ).toHaveLength(1);
      const [page] = payloads(access, "notify/named-page");
      expect(page).toEqual({
        type: "notify/named-page",
        numbers: [number],
        sourceRepoId: 900,
        sourceNumber: 7,
        commentId: 55,
        said: { title: "Wire it up", sentence: "New words." },
        after: 0,
      });
      const puts: string[] = [];
      NotifyRecord.recordNamedPage(
        access.context,
        {
          type: "notify/named-page",
          ...(page as Omit<NotifyRecord.NamedPageMessage, "type">),
        },
        {
          put: (dest, item) => {
            if (item.type === "inbox/delivery")
              puts.push(dest + " " + JSON.stringify(item.delivery.state?.now));
          },
        },
        T0 + 1,
      );
      const facet = JSON.stringify({
        "referenced:900.7.55": JSON.stringify({
          from: "public",
          number: 7,
          title: "Wire it up",
          words: "New words.",
          repoId: 900,
        }),
      });
      expect(puts.sort()).toEqual(
        [OWNER, AGENT].map((id) => "inbox:" + String(id) + " " + facet).sort(),
      );
    });
  });
  it("says nothing of an issue deleted since: a first naming isn't sent, and an edit goes without its words (githost#551)", async () => {
    const fake = fakePort({ "acme/api": 900 });
    await withCollab(async (plain) => {
      const access = withPorts(plain, fake.port);
      const { number } = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Wire it up" }, mentions: [] },
        T0,
      );
      const out: IssuesXref.OutMessage = {
        type: "issues/xref-out",
        by: owner.actor,
        act: ActsSql.put(access.context.sql, owner.act),
        refs: [
          {
            owner: "acme",
            name: "api",
            number: 7,
            sentence: "It breaks acme/api#7.",
          },
        ],
        source: { number, title: "Wire it up", isPull: false },
      };
      const sends = () =>
        payloads(access, "issues/xref-send") as IssuesXref.SendMessage[];
      // Both kinds resolved before the deletion, and waiting to be sent.
      await IssuesXref.outStep(access.context, out, T0);
      await IssuesXref.outStep(access.context, { ...out, rewrite: true }, T0);
      const waiting = sends();
      expect(waiting.map((m) => m.source.said?.title)).toEqual([
        "Wire it up",
        "Wire it up",
      ]);
      IssuesDelete.deleteIssue(access, owner, number, T0 + 1);
      const before = sends().length;

      for (const m of waiting) await IssuesXref.sendStep(access.context, m);
      const blank = { title: "", sentence: "" };
      expect(fake.told.map(([, , source]) => source)).toMatchObject([
        { number, rewrite: true, said: blank },
      ]);

      // And both kinds not resolved yet.
      await IssuesXref.outStep(access.context, out, T0 + 2);
      expect(sends()).toHaveLength(before);
      await IssuesXref.outStep(
        access.context,
        { ...out, rewrite: true },
        T0 + 2,
      );
      expect(sends().slice(before)).toMatchObject([
        { source: { number, rewrite: true, said: blank } },
      ]);
    });
  });
});

describe("cross-references: within the repository", () => {
  it("reads #n once each, and not in a word, a URL, an entity, code or another repository's name", () => {
    expect(
      IssuesRefs.ownRefsOf(
        "Fixes #3, then (#4) and #3. Not a#5, https://x.test/a/b#6, &#7;, acme/api#8, #0 or `#9`.\n```\n#10\n",
      ),
    ).toEqual([
      {
        number: 3,
        sentence:
          "Fixes #3, then (#4) and #3. Not a#5, https://x.test/a/b#6, &#7;, acme/api#8, #0 or `#9`.",
      },
      {
        number: 4,
        sentence:
          "Fixes #3, then (#4) and #3. Not a#5, https://x.test/a/b#6, &#7;, acme/api#8, #0 or `#9`.",
      },
    ]);
    const many = Array.from({ length: 30 }, (_, i) => "#" + String(i + 1));
    expect(IssuesRefs.ownRefsOf(many.join(" "))).toHaveLength(20);
  });

  it("records who mentioned an issue and where, once per source, from a private repository too", async () => {
    const fake = fakePort({ "acme/self": 1001, "acme/api": 900 });
    const refs = await withCollab(async (plain) => {
      const access = withPorts(plain, fake.port, "private");
      const open = (title: string, body: string) =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title, body }, mentions: [] },
          T0,
        ).number;
      const target = open("Target", "I'm #1 myself.");
      const source = open("Source", `Blocked by #${String(target)}, #999.`);
      IssuesOps.commentOn(
        access,
        owner,
        { number: source, body: `Still #${String(target)}`, mentions: [] },
        T0,
      );
      const full = open("In full", "");
      // Its own name in full, once resolved: the same event, crediting who wrote it; another
      // repository is told only which issue named it.
      await IssuesXref.outStep(
        access.context,
        {
          type: "issues/xref-out",
          by: owner.actor,
          act: ActsSql.put(access.context.sql, owner.act),
          refs: [
            {
              owner: "acme",
              name: "self",
              number: target,
              sentence: "acme/self#1",
            },
            { owner: "acme", name: "api", number: 7, sentence: "acme/api#7" },
          ],
          source: { number: full, title: "In full", isPull: false },
        },
        T0,
      );
      expect(payloads(access, "issues/xref-send")).toEqual([
        {
          type: "issues/xref-send",
          target: 900,
          number: 7,
          source: { repoId: 1001, number: full, isPull: false },
        },
      ]);
      const own = access.context.entity.name;
      open("Own name", `See octo/${own}#1 and acme/api#7`);
      expect(payloads(access, "issues/xref-out")).toMatchObject([
        {
          refs: [
            { owner: "octo", name: own, number: 1 },
            { owner: "acme", name: "api", number: 7 },
          ],
        },
      ]);
      const { context } = access;
      return IssuesSql.selectEvents(
        context.sql,
        context.entity.repoId,
        target,
        0,
        100,
      )
        .items.filter((e) => e.data.event === "cross-referenced")
        .map((e) => [
          e.actor === null ? undefined : accountOf(e.actor).accountId,
          e.source?.title,
          e.source?.state,
          e.source?.author,
        ]);
    });
    expect(refs).toEqual([
      [OWNER, "Source", "open", OWNER],
      [OWNER, "In full", "open", OWNER],
    ]);
  });
});

describe("cross-references: into the target", () => {
  it("records each source once, with none of its words or its title, and refuses an issue that isn't here", async () => {
    await withCollab((access) => {
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Target" }, mentions: [] },
        T0,
      );
      const source: CrossRefsPort.Source = {
        repoId: 900,
        number: 7,
        isPull: true,
        said: { title: "Wire it up", sentence: "Needs acme/self#1." },
      };
      const { context } = access;
      expect(IssuesXref.received(context, issue.number, source, T0)).toBe(true);
      expect(IssuesXref.received(context, issue.number, source, T0 + 1)).toBe(
        true,
      );
      expect(IssuesXref.received(context, 999, source, T0)).toBe(false);
      const refs = IssuesSql.selectEvents(
        context.sql,
        context.entity.repoId,
        issue.number,
        0,
        100,
      ).items.filter((e) => e.data.event === "cross-referenced");
      expect(refs.map((e) => [e.actor, e.source])).toEqual([
        [
          null,
          {
            repoId: 900,
            number: 7,
            title: null,
            isPull: true,
            author: null,
            state: null,
            draft: null,
            mergedAt: null,
            closedAt: null,
            // Its words are the other repository's, read there: no copy to outlive an edit or a delete.
            sentence: null,
          },
        ],
      ]);
      const kept = [
        ...context.sql.exec("SELECT data AS kept FROM issue_events"),
        ...context.sql.exec("SELECT payload AS kept FROM repo_events"),
      ];
      expect(JSON.stringify(kept)).not.toContain("Needs acme");
      expect(JSON.stringify(kept)).not.toContain("Wire it up");

      // One recorded with its title loses it, and nothing else; with none left, no row is written.
      const { sql } = context;
      const data = () =>
        sql
          .exec<{ data: string }>(
            "SELECT data FROM issue_events WHERE event = 'cross-referenced'",
          )
          .toArray();
      const now = data();
      sql.exec(
        "UPDATE issue_events SET data = json_set(data, '$.sourceTitle', 'Wire it up') WHERE event = 'cross-referenced'",
      );
      expect(data()).not.toEqual(now);
      sql.exec(noSourceTitles);
      expect(data()).toEqual(now);
      expect(sql.exec(noSourceTitles).rowsWritten).toBe(0);
    });
  });
});

describe("cross-references: the words, as their source says them now", () => {
  it("follows an edit, and goes with a deleted comment", async () => {
    await withCollab((access) => {
      const { context } = access;
      const open = (title: string, body: string) =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title, body }, mentions: [] },
          T0,
        ).number;
      const says = (target: number) =>
        IssuesSql.selectEvents(
          context.sql,
          context.entity.repoId,
          target,
          0,
          100,
        )
          .items.filter((e) => e.data.event === "cross-referenced")
          .map((e) => e.source?.sentence);
      const a = open("Named by a body", "");
      const b = open("Named by a comment", "");
      const source = open("Source", `First words, see #${String(a)}.`);
      const comment = IssuesOps.commentOn(
        access,
        owner,
        {
          number: source,
          body: `Spoken words, see #${String(b)}.`,
          mentions: [],
        },
        T0,
      );
      expect([says(a), says(b)]).toEqual([
        [`First words, see #${String(a)}.`],
        [`Spoken words, see #${String(b)}.`],
      ]);
      const edit = (body: string) =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: source, patch: { body }, mentions: [] },
          T0 + 1,
        );
      edit(`Second words, see #${String(a)}.`);
      expect(says(a)).toEqual([`Second words, see #${String(a)}.`]);
      // Another repository's issue of the same number, or a longer number, isn't this one.
      edit(`See other/repo#${String(a)} and #${String(a)}0.`);
      expect(says(a)).toEqual([null]);
      edit("Names nothing now.");
      expect(says(a)).toEqual([null]);
      // Another of its texts that still names it speaks for it.
      const other = IssuesOps.commentOn(
        access,
        owner,
        { number: source, body: `Still #${String(a)}.`, mentions: [] },
        T0 + 1,
      );
      expect(says(a)).toEqual([`Still #${String(a)}.`]);
      IssuesOps.deleteComment(access, owner, other.commentId, T0 + 2);
      expect(says(a)).toEqual([null]);
      IssuesOps.deleteComment(access, owner, comment.commentId, T0 + 2);
      expect(says(b)).toEqual([null]);
      // Nor does any log keep them.
      const kept = [
        ...context.sql.exec("SELECT data AS kept FROM issue_events"),
        ...context.sql.exec("SELECT payload AS kept FROM repo_events"),
      ];
      expect(JSON.stringify(kept)).not.toMatch(/First words|Spoken words/);
    });
  });
});

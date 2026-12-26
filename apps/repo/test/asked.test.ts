// What a pull request was asked for (issues-asked.ts, githost#1095) over real DO SQL: the issues its description closes,
// in the words of whoever opened each, with what they alone added later.
import { listVersions } from "@githost/lib/versions";
import { describe, expect, it } from "vitest";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import {
  LATER_AMONG,
  MAX_LATER,
  MAX_REQUESTS,
} from "../src/issues/issues-asked.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const person = acting(PERSON, "write");
const other = acting(OTHER, "write");
const agent = acting(AGENT, "write", OWNER);
/** Where agents' account numbers start. */
const AGENT_IDS = 2 ** 30;
const A = "a".repeat(40);
const B = "b".repeat(40);

const issue = (
  access: Repo.ContextAccess,
  title: string,
  body = "",
  by = person,
): number =>
  IssuesOps.openIssue(access, by, { create: { title, body }, mentions: [] }, T0)
    .number;

let branch = 0;
const pull = (access: Repo.ContextAccess, body: string, by = agent): number =>
  PullsOps.openPull(
    access,
    by,
    {
      create: {
        title: "Done",
        body,
        head: { ref: `work-${String((branch += 1))}`, oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).issue.number;

const say = (
  access: Repo.ContextAccess,
  by: Issues.Acting,
  number: number,
  body: string,
  at: number,
) => IssuesOps.commentOn(access, by, { number, body, mentions: [] }, T0 + at);

const askedOf = (
  access: Repo.ContextAccess,
  number: number,
  askedAs?: string,
): Issues.Asked | undefined =>
  PullsOps.readPullPage(access, owner, number, { askedAs }).asked;

describe("what a pull request was asked for", () => {
  it("is the request's words as they stand, who changed them, and what the asker alone added", async () => {
    const out = await withCollab((access) => {
      const n = issue(access, "The rates page", "Keep every rule.");
      say(access, person, n, "And the prices.", 1);
      say(access, other, n, "Me too.", 2);
      say(access, agent, n, "On it.", 3);
      const p = pull(access, `Easier to read.\n\nFixes #${String(n)}`);
      const before = askedOf(access, p, "ines/app");
      IssuesOps.editIssue(
        access,
        agent,
        { number: n, patch: { body: "Drop a rule." }, mentions: [] },
        T0 + 9,
      );
      return { before, after: askedOf(access, p, "ines/app"), n };
    });
    const [was] = out.before?.requests ?? [];
    expect(was).toMatchObject({
      number: out.n,
      title: "The rates page",
      body: "Keep every rule.",
      author: { accountId: PERSON },
      earlier: false,
    });
    expect(was?.edited).toBeUndefined();
    expect(was?.later.map((c) => c.body)).toEqual(["And the prices."]);
    expect(out.after?.requests[0]).toMatchObject({
      body: "Drop a rule.",
      edited: { at: T0 + 9, by: AGENT },
    });
  });

  it("says when somebody else gave it its title, and what it was before", async () => {
    const out = await withCollab((access) => {
      const n = issue(access, "Easier to read, and keep every rule");
      const p = pull(access, `Fixes #${String(n)}`);
      const rename = (by: Issues.Acting, title: string, at: number) => {
        IssuesOps.editIssue(
          access,
          by,
          { number: n, patch: { title }, mentions: [] },
          T0 + at,
        );
        return askedOf(access, p, "ines/app")?.requests[0]?.renamed;
      };
      // Restored from its history, the title is theirs again, and that isn't a rename.
      const restore = () => {
        const thingId = `issue/${String(n)}/title`;
        const kept = listVersions(
          access.context.sql,
          IssuesSql.VERSIONS_TABLE,
          thingId,
          { limit: 10 },
        );
        IssuesOps.restoreVersion(
          access,
          person,
          { thingId, version: Math.max(...kept.map((v) => v.version)) },
          T0 + 5,
        );
        const [request] = askedOf(access, p, "ines/app")?.requests ?? [];
        return [request?.title, request?.renamed];
      };
      return {
        own: rename(person, "Easier to read, keep every rule", 1),
        theirs: rename(agent, "Easier to read", 2),
        back: rename(person, "Easier, and keep every rule", 3),
        again: rename(agent, "Easier", 4),
        restored: restore(),
      };
    });
    expect(out.own).toBeUndefined();
    expect(out.theirs).toMatchObject({
      at: T0 + 2,
      by: { accountId: AGENT },
      from: "Easier to read, keep every rule",
    });
    expect(out.back).toBeUndefined();
    expect(out.again?.by).toMatchObject({ accountId: AGENT });
    expect(out.restored).toEqual(["Easier, and keep every rule", undefined]);
  });

  it("keeps the newest of what they added, and says when there's more", async () => {
    const out = await withCollab((access) => {
      const n = issue(access, "Rates");
      const p = pull(access, `Fixes #${String(n)}`);
      for (let i = 1; i <= MAX_LATER + 1; i++)
        say(access, person, n, String(i), i);
      const many = askedOf(access, p, "ines/app");
      const quiet = issue(access, "Hours");
      say(access, person, quiet, "Long ago", 1);
      for (let i = 0; i < LATER_AMONG; i++)
        say(access, other, quiet, "Chat", 2 + i);
      return {
        many,
        quiet: askedOf(
          access,
          pull(access, `Closes #${String(quiet)}`),
          "ines/app",
        ),
      };
    });
    expect(out.many?.requests[0]?.later.map((c) => c.body)).toEqual([
      "2",
      "3",
      "4",
    ]);
    expect(out.many?.requests[0]?.earlier).toBe(true);
    // Past the newest it looks through, it doesn't say that they added nothing.
    expect(out.quiet?.requests[0]).toMatchObject({ later: [], earlier: true });
  });

  it("tells a request from a mention, a pull request, a deleted issue and one elsewhere", async () => {
    const out = await withCollab((access) => {
      const n = issue(access, "Rates");
      const gone = issue(access, "Gone");
      const first = pull(access, "");
      const ask = (body: string) =>
        askedOf(access, pull(access, body), "ines/app");
      IssuesDelete.deleteIssue(access, owner, gone, T0 + 1);
      return {
        n,
        none: ask("Easier to read."),
        named: ask(`Part of #${String(n)}, after #${String(first)}`),
        wrong: ask(`Fixes #${String(first)}, fixes #${String(gone)}`),
        own: ask(`Fixes Ines/App#${String(n)}`),
        elsewhere: ask(`Fixes ines/web#4 and closes #${String(n)}`),
        many: ask(
          Array.from(
            { length: MAX_REQUESTS + 1 },
            (_, i) => `Fixes #${String(issue(access, `More ${String(i)}`))}`,
          ).join("\n"),
        ),
        unasked: askedOf(access, first),
      };
    });
    const numbers = (a: Issues.Asked | undefined) => [
      a?.requests.map((r) => r.number),
      a?.mentions.map((h) => h.number),
      a?.elsewhere,
    ];
    expect(numbers(out.none)).toEqual([[], [], []]);
    expect(numbers(out.named)).toEqual([[], [out.n], []]);
    expect(numbers(out.wrong)).toEqual([[], [], []]);
    expect(numbers(out.own)).toEqual([[out.n], [], []]);
    expect(numbers(out.elsewhere)).toEqual([
      [out.n],
      [],
      [{ repo: "ines/web", number: 4 }],
    ]);
    expect(out.many?.requests).toHaveLength(MAX_REQUESTS);
    expect(out.many?.more.map((h) => h.title)).toEqual(["More 3"]);
    expect(out.unasked).toBeUndefined();
  });

  it("is said only while the pull request is open", async () => {
    const asked = await withCollab((access) => {
      const p = pull(access, `Fixes #${String(issue(access, "Rates"))}`);
      PullsOps.editPull(
        access,
        owner,
        { number: p, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      return askedOf(access, p, "ines/app");
    });
    expect(asked).toBeUndefined();
  });

  it("is still said once its own agent merged it, until a person has reviewed it", async () => {
    // An agent's account by its number, which the fixtures' own isn't.
    const own = acting(AGENT_IDS, "write", OWNER);
    const out = await withCollab((access) => {
      const merged = (
        by: Issues.Acting,
        reviews: readonly Issues.Acting[],
      ): { byItself: true | undefined; asked: boolean } => {
        const p = pull(access, `Fixes #${String(issue(access, "Rates"))}`, own);
        for (const who of reviews)
          PullsOps.submitReview(access, who, p, { event: "APPROVE" }, T0 + 1);
        PullsOps.recordMerged(
          access,
          by,
          p,
          { at: T0 + 2, by: by.actor, oid: B, method: "merge" },
          null,
        );
        const page = PullsOps.readPullPage(access, owner, p, {
          askedAs: "ines/app",
        });
        return { byItself: page.byItself, asked: page.asked !== undefined };
      };
      return [
        merged(own, []),
        merged(own, [acting(AGENT_IDS + 1, "write", OWNER)]),
        merged(own, [person]),
        merged(owner, []),
      ];
    });
    const alone = { byItself: true, asked: true };
    const seen = { byItself: undefined, asked: false };
    expect(out).toEqual([alone, alone, seen, seen]);
  });
});

describe("the push that brought a commit", () => {
  it("is the one that put it at the tip, or the first since it was made, among the latest", async () => {
    const out = await withCollab(({ context: { sql } }) => {
      const main = "refs/heads/asked";
      const oid = (n: number): string => n.toString(16).padStart(40, "0");
      for (const [old, next, at] of [
        [1, 2, 100],
        [2, 5, 200],
        [5, 6, 300],
      ] as const)
        sql.exec(
          "INSERT INTO ref_log (ref, old, new, act, at) VALUES (?, ?, ?, 0, ?)",
          main,
          oid(old),
          oid(next),
          at,
        );
      const brought = (n: number, at: number): string | undefined =>
        RefsSql.selectPushWith(sql, main, oid(n), at)?.new;
      return [brought(5, 0), brought(4, 150), brought(4, 200), brought(9, 301)];
    });
    const five = "5".padStart(40, "0");
    expect(out).toEqual([five, five, five, undefined]);
  });

  it("comes with its pusher's others beside it, until somebody else's work, another session, or a push that replaced", async () => {
    const out = await withCollab(({ context: { sql } }) => {
      const main = "refs/heads/around";
      const oid = (n: number): string => n.toString(16).padStart(40, "0");
      for (const [old, next, agent, session, replaced] of [
        [0, 1, 7, "s", 0],
        [1, 2, 7, "s", 0],
        [2, 3, 8, "s", 0],
        [3, 4, 7, "s", 0],
        [4, 5, 7, "s", 0],
        [5, 6, 7, "t", 0],
        [6, 7, 7, "s", 1],
        [7, 8, 7, "s", 0],
      ] as const)
        sql.exec(
          "INSERT INTO ref_log (ref, old, new, agent_id, session, replaced, act, at) VALUES (?, ?, ?, ?, ?, ?, 0, 1)",
          main,
          oid(old),
          oid(next),
          agent,
          session,
          replaced,
        );
      const around = (n: number): (readonly number[])[] => {
        const row = RefsSql.selectPushWith(sql, main, oid(n), 0);
        if (row === undefined) return [];
        const { run, apart } = RefsSql.selectPushesAround(sql, main, row);
        return [
          run.map((r) => Number.parseInt(r.new, 16)),
          apart.map((r) => Number.parseInt(r.new, 16)),
        ];
      };
      return [around(1), around(2), around(4), around(7), around(8)];
    });
    expect(out).toEqual([
      [
        [1, 2],
        [4, 5, 7, 8],
      ],
      [[2], [1, 4, 5, 7, 8]],
      [
        [4, 5],
        [1, 2, 7, 8],
      ],
      [
        [7, 8],
        [1, 2, 4, 5],
      ],
      [[8], [1, 2, 4, 5, 7]],
    ]);
  });
});

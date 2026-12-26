// "Closes #n" (issues-closing.ts) over real DO SQL, with an engine that answers `log` from a list of
// commits: each move of the default branch queues a range of its own, kept in a row only once there's more to do than one step; each step
// reads one page of `new ^old` and closes the issues its commits (and a merged pull's body) name,
// crediting the merger or the pusher, and nothing else: no other repository, no pull request, nothing
// in code, no other branch.
import { accountOf } from "../src/issues/outside.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as IssuesClosing from "../src/issues/issues-closing.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  OTHER,
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

const fail = (): never => {
  throw new Error("missing");
};

const sig = { name: "Octo", email: "octo@example.com", at: T0 };
const commitOf = (oid: string, message: string): CodeEngineCommit => ({
  oid,
  tree: "f".repeat(40),
  parents: [],
  author: sig,
  committer: sig,
  message,
});

type LogParams = {
  start: string[];
  hide: string[];
  limit: number;
};

/** `commits` (newest first) as one line of history, each the parent of the one before it. */
const chain = (commits: CodeEngineCommit[]): CodeEngineCommit[] =>
  commits.map((c, i) => {
    const parent = commits[i + 1]?.oid;
    return { ...c, parents: parent === undefined ? [] : [parent] };
  });

/** Every commit `from` reaches in `commits`, itself included. */
function reach(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  from: readonly string[],
): Set<string> {
  const seen = new Set<string>();
  const todo = [...from];
  for (let oid = todo.pop(); oid !== undefined; oid = todo.pop()) {
    if (seen.has(oid)) continue;
    seen.add(oid);
    todo.push(...(commits.get(oid)?.parents ?? []));
  }
  return seen;
}

/**
 * An engine whose `log` walks `commits` as git does: what `start` reaches and `hide` doesn't, in
 * the list's order (newest first; their times are equal), at most `limit`, recording each call's
 * params. `during` runs inside the read and may answer instead.
 */
function withLog(
  access: Repo.ContextAccess,
  commits: CodeEngineCommit[],
  calls: LogParams[],
  during?: (call: number) => Engine.Answer<CodeEngineCommit[]> | undefined,
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      if (action !== "log")
        return Promise.reject(new Error("unexpected " + action));
      const p = params as LogParams;
      calls.push(p);
      const instead = during?.(calls.length);
      if (instead !== undefined)
        return Promise.resolve(instead as Engine.Answer<T>);
      const byOid = new Map(commits.map((c) => [c.oid, c]));
      const hidden = reach(byOid, p.hide);
      const shown = reach(byOid, p.start);
      return Promise.resolve({
        ok: true,
        value: commits
          .filter((c) => shown.has(c.oid) && !hidden.has(c.oid))
          .slice(0, p.limit),
      } as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...access.context.ports,
        engine,
        directory: {
          ...access.context.ports.directory,
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: () =>
            Promise.resolve({
              owner: { login: "acme", organization: true },
              ids: new Map(),
            }),
        },
      },
    },
  };
}

function move(
  access: Repo.ContextAccess,
  by: number,
  name: string,
  old: string,
  next: string,
  ownerId: number | null = null,
  over: Partial<Acts.Def> = {},
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: next }],
      {
        act: actOf(by, ownerId, over),
        reason: "push",
        session: null,
      },
      T0,
      true,
    ),
  );
}

/** A token that writes, held to `paths`; []: any. */
const onToken = (paths: readonly string[]): Acts.Credential => ({
  kind: "token",
  id: "t-1",
  scopes: { contents: "write", issues: "write" },
  refs: [],
  paths: paths.length === 0 ? [] : [{ source: "this token", paths }],
});

const issue = (access: Repo.ContextAccess, title: string): number =>
  IssuesOps.openIssue(
    access,
    acting(OWNER, "admin"),
    { create: { title }, mentions: [] },
    T0,
  ).number;

/** Run every queued issues/closes step, as the alarm would. */
async function drain(access: Repo.ContextAccess): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const rows = access.context.sql
      .exec<{ id: number; payload: string }>(
        "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'issues/closes' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const row = rows[0];
    if (row === undefined) return;
    access.context.sql.exec(
      "DELETE FROM actor_queue WHERE messageId = ?",
      row.id,
    );
    await IssuesClosing.closesStep(
      access,
      JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
      T0 + 10,
    );
  }
}

describe("closes #n", () => {
  it("reads only the default branch's new commits, closes this repository's issues they name, and credits the pusher", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const three = issue(plain, "Three");
      const four = issue(plain, "Four");
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fixes #" + String(one) + ", closes acme/web#" + String(two),
          ),
          commitOf(
            B,
            "Resolves other/web#" +
              String(three) +
              "; see `fixes #" +
              String(four) +
              "`",
          ),
        ],
        calls,
      );
      move(access, PERSON, "refs/heads/feature", ZERO, A);
      move(access, PERSON, "refs/heads/feature", A, B);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const state = (n: number) => IssuesSql.selectRow(access.context.sql, n);
      return {
        states: [one, two, three, four].map((n) => state(n)?.state),
        closedBy: state(one)?.closedById ?? null,
        left: access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length,
      };
    });
    // Only main's move from A (not its creation, not feature), read as C ^A.
    expect(calls).toEqual([{ start: [C], hide: [A], limit: 100 }]);
    // #1 and acme/web#2 close; other/web#3 isn't here, and #4 is in code.
    expect(out.states).toEqual(["closed", "closed", "open", "open"]);
    expect(out.closedBy).toBe(PERSON);
    expect(out.left).toBe(0);
  });

  it("is heard by an `issues` hook as the pusher's, and a hook's own commit closes nothing", async () => {
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const access = withLog(
        plain,
        [
          commitOf(C, "Comment on: closes #" + String(two)),
          commitOf(B, "Closes #" + String(one)),
        ],
        [],
      );
      const { sql } = access.context;
      PushHooksSql.writeMods(
        sql,
        {
          ref: "refs/heads/main",
          mods: [
            {
              file: "triage.ts",
              bundle: "e".repeat(40),
              permissions: null,
              hooks: [
                {
                  name: "triage/say",
                  event: "issues.closed",
                  ref: null,
                  paths: null,
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
              code: "export default () => {};",
            },
          ],
        },
        {
          act: actOf(PERSON, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: ZERO,
          new: A,
          pull: null,
        },
        T0,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      move(access, PERSON, "refs/heads/main", B, C, null, { hook: "say" });
      await drain(access);
      return {
        states: [one, two].map((n) => IssuesSql.selectRow(sql, n)?.state),
        heard: sql
          .exec<{ event: string; act: number; actor: number }>(
            "SELECT e.type AS event, q.payload ->> '$.act' AS act, e.actor_id AS actor " +
              "FROM actor_queue q JOIN repo_events e ON e.seq = q.payload ->> '$.seq' " +
              "WHERE q.type = 'pushhooks/event'",
          )
          .toArray()
          .map(({ act, ...e }) => ({
            ...e,
            standing: Acts.standingOf(ActsSql.select(sql, act), false),
          })),
      };
    });
    expect(out.states).toEqual(["closed", "open"]);
    expect(out.heard).toEqual([
      { event: "issues.closed", standing: "writer", actor: PERSON },
    ]);
  });

  it("queues a range for each push, as its pusher's, and writes no row for one", async () => {
    const out = await withCollab((access) => {
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      move(access, PERSON, "refs/heads/main", B, C);
      move(access, OTHER, "refs/heads/main", C, A);
      const { sql } = access.context;
      return Promise.resolve({
        ranges: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'issues/closes' ORDER BY messageId",
          )
          .toArray()
          .map(({ payload }) => {
            const m = JSON.parse(payload) as IssuesClosing.ClosesMessage;
            return "id" in m
              ? m
              : [ActsSql.select(sql, m.act).accountId, m.old, m.new];
          }),
        rows: sql.exec("SELECT id FROM issue_closing").toArray(),
      });
    });
    expect(out.ranges).toEqual([
      [PERSON, A, B],
      [PERSON, B, C],
      [OTHER, C, A],
    ]);
    expect(out.rows).toEqual([]);
  });

  it("pages a long push a hundred commits at a time", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Deep");
      const commits = chain(
        Array.from({ length: 150 }, (_, i) =>
          commitOf(
            (i + 1).toString(16).padStart(40, "0"),
            i === 149 ? "fix #" + String(n) : "work",
          ),
        ),
      );
      const access = withLog(plain, commits, calls);
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, commits[0]?.oid ?? B);
      await drain(access);
      return IssuesSql.selectRow(access.context.sql, n)?.state;
    });
    // The second page walks from where the first stopped, not through it again.
    expect(calls.map((c) => c.start)).toEqual([
      [(1).toString(16).padStart(40, "0")],
      [(101).toString(16).padStart(40, "0")],
    ]);
    expect(out).toBe("closed");
  });

  it("closes what a merged pull's body names, credited to its merger, and never a pull request", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Bug");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            body: "Fixes #" + String(n),
            head: { ref: "fix", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "squash",
        },
      });
      const access = withLog(
        plain,
        [
          commitOf(
            C,
            "Fix it (#" + String(pull) + "), closes #" + String(pull),
          ),
        ],
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const row = IssuesSql.selectRow(access.context.sql, n);
      return {
        state: row?.state,
        by: row?.closedById,
        pull: IssuesSql.selectRow(access.context.sql, pull)?.state,
      };
    });
    expect(out).toEqual({ state: "closed", by: OWNER, pull: "open" });
  });

  it("closes what a squashed pull's own commits name, credited to its merger with the squash commit, and reads only the pull's (githost#18)", async () => {
    const H1 = "1".repeat(40);
    const H2 = "2".repeat(40);
    const S = "5".repeat(40);
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const described = issue(plain, "Named by the description");
      const committed = issue(plain, "Named by a commit of the pull");
      const before = issue(plain, "Named on the branch before");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            body: "Closes #" + String(described),
            head: { ref: "fix", oid: H2, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: S,
          method: "squash",
        },
      });
      // main: A; the pull: A ← H1 ← H2; squashed onto A as S, whose message is the pull's title.
      const access = withLog(
        plain,
        [
          { ...commitOf(S, "Fix it (#" + String(pull) + ")"), parents: [A] },
          { ...commitOf(H2, "Tidy up"), parents: [H1] },
          {
            ...commitOf(H1, "Fixes #" + String(committed)),
            parents: [A],
          },
          commitOf(A, "Fixes #" + String(before)),
        ],
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      access.context.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'issues/closes'",
      );
      move(access, PERSON, "refs/heads/main", A, S);
      for (let i = 0; i < 10; i += 1) {
        const [row] = access.context.sql
          .exec<{ id: number; type: string; payload: string }>(
            "SELECT messageId AS id, type, payload FROM actor_queue WHERE type IN ('issues/closes', 'issues/pull-closes') ORDER BY messageId LIMIT 1",
          )
          .toArray();
        if (row === undefined) break;
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE messageId = ?",
          row.id,
        );
        if (row.type === "issues/closes")
          await IssuesClosing.closesStep(
            access,
            JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
            T0 + 10,
          );
        else
          await IssuesClosing.pullClosesStep(
            access,
            JSON.parse(row.payload) as IssuesClosing.PullClosesMessage,
            T0 + 10,
          );
      }
      const closed = (n: number) =>
        access.context.sql
          .exec<{ actor: number | null; data: string }>(
            "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND json_extract(data, '$.event') = 'closed'",
            n,
          )
          .toArray()
          .map((r): [number | null, unknown] => [r.actor, JSON.parse(r.data)]);
      return {
        described: closed(described),
        committed: closed(committed),
        before: IssuesSql.selectRow(access.context.sql, before)?.state,
        pull,
      };
    });
    const event = {
      event: "closed",
      stateReason: "completed",
      commitOid: S,
      pull: out.pull,
    };
    expect(out.described).toEqual([[OWNER, event]]);
    expect(out.committed).toEqual([[OWNER, event]]);
    // What the branch already had isn't the pull's: hidden from the walk.
    expect(out.before).toBe("open");
    expect(calls.at(-1)).toMatchObject({ start: [H2], hide: [A] });
  });

  it("leaves a range being read as it is: a push meanwhile is a range of its own", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const one = issue(plain, "One");
      const two = issue(plain, "Two");
      const history = [
        commitOf(C, "fixes #" + String(two)),
        commitOf(B, "fixes #" + String(one)),
      ];
      let access: Repo.ContextAccess = plain;
      access = withLog(plain, history, calls, (call) => {
        // The push lands while the first read awaits the engine.
        if (call === 1) move(access, PERSON, "refs/heads/main", B, C);
        return undefined;
      });
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      return [one, two].map(
        (n) => IssuesSql.selectRow(access.context.sql, n)?.state,
      );
    });
    expect(calls.map((c) => [c.start, c.hide])).toEqual([
      [[B], [A]],
      [[C], [B]],
    ]);
    expect(out).toEqual(["closed", "closed"]);
  });

  it("keeps a range the engine can't read yet, backing off to hourly, and drops it only after two days", async () => {
    const out = await withCollab(async (plain) => {
      const access = withLog(plain, [], [], () => ({
        ok: false,
        status: 500,
        message: "engine down",
      }));
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      const waiting = () =>
        access.context.sql
          .exec<{ payload: string; scheduled: number }>(
            "SELECT payload, scheduled FROM actor_queue WHERE type = 'issues/closes'",
          )
          .one();
      const step = () =>
        JSON.parse(waiting().payload) as IssuesClosing.ClosesMessage;
      const ranges = () =>
        access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length;
      const delays: number[] = [];
      let at = T0;
      for (let i = 0; i < 12; i += 1) {
        const message = step();
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'issues/closes'",
        );
        await IssuesClosing.closesStep(access, message, at);
        const next = waiting().scheduled;
        delays.push(next - at);
        at = next;
      }
      const kept = ranges() === 1;
      await IssuesClosing.closesStep(
        access,
        step(),
        T0 + IssuesClosing.CLOSING_GIVE_UP_MS,
      );
      return {
        delays,
        kept,
        dropped: ranges() === 0,
      };
    });
    const minute = 60_000;
    expect(out.delays).toEqual([
      minute,
      2 * minute,
      4 * minute,
      8 * minute,
      16 * minute,
      32 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
      60 * minute,
    ]);
    expect(out.kept).toBe(true);
    expect(out.dropped).toBe(true);
  });

  it("says which commit mentioned an issue it didn't close, once, and not on the pull request it merged", async () => {
    const out = await withCollab(async (plain) => {
      const named = issue(plain, "Named");
      const closed = issue(plain, "Closed");
      const pull = PullsOps.openPull(
        plain,
        acting(PERSON, "write"),
        {
          create: {
            title: "Fix it",
            head: { ref: "fix", oid: D, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      PullsSql.update(plain.context.sql, {
        number: pull,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "squash",
        },
      });
      const access = withLog(
        plain,
        chain([
          commitOf(C, `Fix it (#${String(pull)}), after #${String(named)}`),
          commitOf(B, `See #${String(named)}; fixes #${String(closed)}`),
        ]),
        [],
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      // The same commits read again add nothing.
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      const { sql, entity } = access.context;
      return [named, closed, pull].map((n) =>
        IssuesSql.selectEvents(sql, entity.repoId, n, 0, 100).items.flatMap(
          (e) =>
            e.data.event === "referenced"
              ? [
                  [
                    e.actor === null ? undefined : accountOf(e.actor).accountId,
                    e.data.commitOid,
                  ],
                ]
              : [],
        ),
      );
    });
    expect(out).toEqual([
      [
        [PERSON, B],
        [OWNER, C],
      ],
      [],
      [],
    ]);
  });

  it("tells its owner's Tenant what an agent did of an issue it closed by itself: its commit, though its push is read later, and its last words (githost#1114)", async () => {
    const AGENT = 2 ** 40 + 1;
    const out = await withCollab(async (plain) => {
      const [work, before, byPerson, again] = [
        "Agent's",
        "Read before it's closed",
        "Person's",
        "Reopened",
      ].map((title) => issue(plain, title)) as [number, number, number, number];
      const access = withLog(
        plain,
        chain([
          commitOf(C, "Empty the notes"),
          commitOf(
            B,
            `Bigger words\n\nRefs #${String(work)}, #${String(byPerson)} and #${String(again)}`,
          ),
          commitOf(D, `Refs #${String(before)}`),
        ]),
        [],
      );
      const set = (
        n: number,
        state: "open" | "closed",
        by: number,
        at: number,
      ) =>
        IssuesOps.editIssue(
          access,
          acting(by, "write", by === AGENT ? OWNER : null),
          {
            number: n,
            patch: {
              state,
              stateReason: state === "closed" ? "completed" : null,
            },
            mentions: [],
          },
          at,
        );
      /** What the Tenant is told last of where each issue's work is. */
      const told = () => {
        const last = new Map<number, unknown>();
        for (const p of ReplicationOps.pending(access.context)) {
          const e = parseEvent(JSON.parse(p.event));
          if (e?.type === "review/upsert") last.set(e.entry.number, e.did);
        }
        return [work, before, byPerson, again].map((n) => last.get(n));
      };
      move(access, AGENT, "refs/heads/main", ZERO, A, OWNER);
      move(access, AGENT, "refs/heads/main", A, D, OWNER);
      await drain(access);
      const say = (n: number, by: number, at: number) =>
        IssuesOps.commentOn(
          access,
          acting(by, "write", by === AGENT ? OWNER : null),
          { number: n, body: "Done.", mentions: [] },
          at,
        ).commentId;
      const said = say(work, AGENT, T0 + 4);
      const old = say(again, AGENT, T0 + 4);
      for (const n of [work, before, again]) set(n, "closed", AGENT, T0 + 5);
      say(work, OWNER, T0 + 6);
      set(byPerson, "closed", PERSON, T0 + 5);
      const closed = told();
      move(access, AGENT, "refs/heads/main", D, C, OWNER);
      await drain(access);
      const read = told();
      // Opened again, the old work isn't what closes it next.
      set(again, "open", OWNER, T0 + 20);
      set(again, "closed", AGENT, T0 + 30);
      return { closed, read, reopened: told(), said, old };
    });
    const { said, old, ...then } = out;
    const did = (commit: string | null, comment: number | null = null) => ({
      commit,
      comment,
    });
    expect(then).toEqual({
      closed: [did(null, said), did(D), undefined, did(null, old)],
      read: [did(B, said), did(D), undefined, did(B, old)],
      reopened: [did(B, said), did(D), undefined, did(null)],
    });
  });

  it("closes at most fifty references a message names, and at most a hundred a step, carrying the rest", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const numbers = Array.from({ length: 160 }, (_, i) =>
        issue(plain, "Issue " + String(i)),
      );
      const names = (from: number, to: number) =>
        numbers
          .slice(from, to)
          .map((n) => "fixes #" + String(n))
          .join(", ");
      const access = withLog(
        plain,
        chain([
          // Newest first: the oldest, B, is read first.
          commitOf(D, names(100, 160)),
          commitOf(C, names(50, 100)),
          commitOf(B, names(0, 50)),
        ]),
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, D);
      const steps: number[] = [];
      const closed = () =>
        numbers.filter(
          (n) => IssuesSql.selectRow(access.context.sql, n)?.state === "closed",
        ).length;
      for (let i = 0; i < 3; i += 1) {
        const row = access.context.sql
          .exec<{ id: number; payload: string }>(
            "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'issues/closes' LIMIT 1",
          )
          .toArray()[0];
        if (row === undefined) break;
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE messageId = ?",
          row.id,
        );
        await IssuesClosing.closesStep(
          access,
          JSON.parse(row.payload) as IssuesClosing.ClosesMessage,
          T0 + 10,
        );
        steps.push(closed());
      }
      return {
        steps,
        last: numbers
          .slice(150)
          .map((n) => IssuesSql.selectRow(access.context.sql, n)?.state),
      };
    });
    // B and C (100) in the first step; D in the second, its first fifty only.
    expect(out.steps).toEqual([100, 150]);
    expect(out.last.every((s) => s === "open")).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("walks every branch a merge brings, past the starts one page takes, and the old tip's side never", async () => {
    const calls: LogParams[] = [];
    const out = await withCollab(async (plain) => {
      const branches = 400;
      const numbers = Array.from({ length: branches }, (_, i) =>
        issue(plain, "Branch " + String(i)),
      );
      const tips = numbers.map((n, i) =>
        commitOf((i + 1).toString(16).padStart(40, "0"), "fixes #" + String(n)),
      );
      // The merge's first parent is the old tip, as a merge into main has it.
      const merge = {
        ...commitOf(D, "Merge the branches"),
        parents: [A, ...tips.map((t) => t.oid)],
      };
      const access = withLog(
        plain,
        [merge, commitOf(A, "fixes #1"), ...tips],
        calls,
      );
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, D);
      await drain(access);
      return {
        open: numbers.filter(
          (n) => IssuesSql.selectRow(access.context.sql, n)?.state !== "closed",
        ).length,
        starts: calls.map((c) => c.start.length),
        hidden: calls.every((c) => c.hide.length === 1 && c.hide[0] === A),
        left: access.context.sql.exec("SELECT id FROM issue_closing").toArray()
          .length,
      };
    });
    expect(out.open).toBe(0);
    // The old tip is a start the walk never reads: a short page drops it, and the range is done.
    expect(out.left).toBe(0);
    expect(Math.max(...out.starts)).toBeLessThanOrEqual(256);
    expect(out.hidden).toBe(true);
  });

  it("doesn't close again an issue reopened since, when a later page reads its commit again", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "Flaky");
      const commits = chain(
        Array.from({ length: IssuesClosing.CLOSING_PAGE + 1 }, (_, i) =>
          commitOf(
            (i + 1).toString(16).padStart(40, "0"),
            i === IssuesClosing.CLOSING_PAGE - 1
              ? "fixes #" + String(n)
              : "work",
          ),
        ),
      );
      const last = commits[IssuesClosing.CLOSING_PAGE - 1];
      let access: Repo.ContextAccess = plain;
      access = withLog(plain, commits, [], (call) => {
        if (call !== 2 || last === undefined) return undefined;
        // Reopened between the pages; commits with equal times bring its closer back.
        IssuesOps.setState(
          access,
          acting(OWNER, "admin"),
          IssuesSql.selectRow(access.context.sql, n) ?? fail(),
          { state: "open", stateReason: null },
          T0 + 5,
        );
        return { ok: true, value: [last] };
      });
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, commits[0]?.oid ?? B);
      await drain(access);
      return IssuesSql.selectRow(access.context.sql, n)?.state;
    });
    expect(out).toBe("open");
  });

  it("drops a range the engine says it can't read, at once", async () => {
    const out = await withCollab(async (plain) => {
      const access = withLog(plain, [], [], () => ({
        ok: false,
        status: 404,
        message: "not found",
      }));
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, B);
      await drain(access);
      return access.context.sql.exec("SELECT id FROM issue_closing").toArray()
        .length;
    });
    expect(out).toBe(0);
  });

  it("tries a page again when the owner's login can't be read, rather than skip its qualified references", async () => {
    const out = await withCollab(async (plain) => {
      const n = issue(plain, "One");
      const logged = withLog(
        plain,
        [commitOf(C, "closes acme/web#" + String(n))],
        [],
      );
      let reads = 0;
      const access: Repo.ContextAccess = {
        ...logged,
        context: {
          ...logged.context,
          ports: {
            ...logged.context.ports,
            directory: {
              ...logged.context.ports.directory,
              placeholders: () => Promise.resolve(new Map()),
              codeOwners: (...args) => {
                reads += 1;
                return reads === 1
                  ? Promise.reject(new Error("directory down"))
                  : logged.context.ports.directory.codeOwners(...args);
              },
            },
          },
        },
      };
      move(access, PERSON, "refs/heads/main", ZERO, A);
      move(access, PERSON, "refs/heads/main", A, C);
      await drain(access);
      return {
        reads,
        state: IssuesSql.selectRow(access.context.sql, n)?.state,
      };
    });
    expect(out.reads).toBe(2);
    expect(out.state).toBe("closed");
  });
});

describe("closes #n as each push", () => {
  it("closes as the act that pushed: each push's range has its own, with what its pusher could do then", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      const fixed = issue(plain, "Fixed");
      const access = withLog(
        plain,
        chain([commitOf(D, "More"), commitOf(C, "Fixes #" + String(fixed))]),
        [],
      );
      const narrowed = { credential: onToken(["issues/"]) };
      move(access, AGENT, "refs/heads/main", ZERO, A, OWNER);
      move(access, AGENT, "refs/heads/main", A, C, OWNER);
      move(access, AGENT, "refs/heads/main", C, D, OWNER, narrowed);
      const ranges = sql
        .exec<{ act: number }>(
          "SELECT payload ->> '$.act' AS act FROM actor_queue WHERE type = 'issues/closes' ORDER BY messageId",
        )
        .toArray()
        .map((r) => {
          const {
            accountId,
            chain: above,
            credential,
          } = ActsSql.select(sql, r.act);
          return [accountId, above, credential.paths.length];
        });
      await drain(access);
      return { ranges, state: IssuesSql.selectRow(sql, fixed)?.state };
    });
    expect(out.ranges).toEqual([
      [AGENT, [OWNER], 0],
      [AGENT, [OWNER], 1],
    ]);
    expect(out.state).toBe("closed");
  });
});

describe("what a pull request closes, and what closes an issue (GET /issues/:n/closing)", () => {
  const AS = "acme/widgets";
  const open = (access: Repo.ContextAccess, body: string, base = "main") =>
    PullsOps.openPull(
      access,
      acting(PERSON, "write"),
      {
        create: {
          title: "Fix it",
          body,
          head: { ref: "fix-" + String(Math.random()), oid: B, repoId: 1001 },
          base: { ref: base, oid: A, repoId: 1001 },
        },
        mentions: [],
      },
      T0,
    ).number;

  it("names the issues a pull's description closes, in its order, and none it only mentions", async () => {
    await withCollab((access) => {
      const [one, two, three, four] = ["one", "two", "three", "four"].map((t) =>
        issue(access, t),
      );
      const other = open(access, "Nothing");
      const pull = open(
        access,
        `Closes #${String(two)}, fixes ACME/widgets#${String(one)}. See #${String(three)}. ` +
          `Fixes other/repo#${String(four)}, fixes #${String(other)}, fixes #9999. \`fixes #${String(four)}\``,
      );
      const answer = IssuesClosing.closing(access, pull, AS);
      expect(answer.issues.map((i) => i.number)).toEqual([two, one]);
      expect(answer.issues[0]).toEqual({
        number: two,
        title: "two",
        state: "open",
        stateReason: null,
      });
      expect(answer.pulls).toEqual([]);
    });
  });

  it("names the pulls that close an issue, the latest first, each once, with where it stands", async () => {
    await withCollab((access) => {
      const n = issue(access, "broken");
      const first = open(access, "Fixes #" + String(n));
      open(access, "Related to #" + String(n));
      const last = open(
        access,
        `Fixes #${String(n)}. Again: fixes #${String(n)}`,
      );
      PullsSql.update(access.context.sql, {
        number: first,
        merged: {
          at: T0,
          by: { accountId: OWNER, ownerId: null },
          oid: C,
          method: "merge",
        },
      });
      // A merge writes when on the issue's row too (recordMerged in pulls-ops.ts).
      IssuesSql.update(access.context.sql, {
        number: first,
        mergedAt: T0,
        updatedAt: T0,
      });
      const { issues, pulls } = IssuesClosing.closing(access, n, AS);
      expect(issues).toEqual([]);
      expect(pulls.map((p) => [p.number, p.merged])).toEqual([
        [last, false],
        [first, true],
      ]);
      expect(pulls[0]?.author).toEqual({ accountId: PERSON, ownerId: null });
      expect(Object.keys(pulls[0] ?? {})).not.toContain("body");
    });
  });

  it("leaves out a pull into another branch, whose merge closes nothing", async () => {
    await withCollab((access) => {
      const n = issue(access, "broken");
      const pull = open(access, "Fixes #" + String(n), "release");
      expect(IssuesClosing.closing(access, pull, AS).issues).toEqual([]);
      expect(IssuesClosing.closing(access, n, AS).pulls).toEqual([]);
    });
  });
});

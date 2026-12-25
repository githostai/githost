// A push to a pull's head branch, through the one door for ref writes (RefsOps.apply): the open
// pulls it heads get a new revision in the push's transaction (approvals dismissed where the base's
// rule says so), and a pulls/lines message for each then asks the engine once where its line comments
// are now: those on changed lines are outdated, and the rest follow their lines.
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeGranted,
  Granted,
} from "@githost/engine/contract";
import { JOB_ID } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import * as PullsFiles from "../src/pulls/pulls-files.ts";
import * as PullsLines from "../src/pulls/pulls-lines.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Refs from "../src/refs/refs.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import { HttpError } from "@githost/lib/http-error";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  ALL_WRITE,
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import linesFollow from "../migrations/pulls/0024-lines-follow.sql";
import { recorded } from "../src/repo/acting.ts";

const A = "a".repeat(40);
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);

const push: Refs.Write = {
  act: actOf(AGENT, OWNER),
  reason: "push",
  session: null,
};

/** Main at A and `topic` at H1, with an open pull from topic onto main. */
function world(access: Repo.ContextAccess): number {
  const { sql } = access.context;
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)", H1);
  return PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Topic",
        head: { ref: "topic", oid: H1, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

let nextComment = 1;

/** A line comment by PERSON on `path`, written at `at` against `commit`. */
function comment(
  access: Repo.ContextAccess,
  number: number,
  path: string,
  commit: string,
  at: number,
  /** null: on the whole file. */
  line: number | null = 3,
  more: Partial<PullsSql.ReviewCommentInsert> = {},
): number {
  const commentId = nextComment++;
  PullsSql.insertReviewComment(access.context.sql, {
    commentId,
    number,
    reviewId: null,
    author: { accountId: PERSON, ownerId: null },
    authorRelation: "collaborator",
    act: actOf(PERSON),
    body: "nit",
    path,
    line,
    side: "RIGHT",
    startLine: null,
    startSide: null,
    commitOid: commit,
    diffHunk: "@@ -1,3 +1,3 @@",
    baseOid: A,
    inReplyTo: null,
    under: null,
    at,
    reach: null,
    ...more,
  });
  return commentId;
}

/** Which of `ids` still have a line (not outdated). */
function current(access: Repo.ContextAccess, ids: readonly number[]): number[] {
  return ids.filter(
    (id) =>
      access.context.sql
        .exec<{ line: number | null }>(
          "SELECT line FROM review_comments WHERE comment_id = ?",
          id,
        )
        .one().line !== null,
  );
}

function move(
  access: Repo.ContextAccess,
  old: string,
  next: string,
  forced: boolean,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: "refs/heads/topic", old, new: next, forced }],
      push,
      now,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

/** The queued pulls/lines messages, in order, taken off the queue. */
function lines(access: Repo.ContextAccess): PullsLines.Message[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "DELETE FROM actor_queue WHERE type = 'pulls/lines' RETURNING payload",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as PullsLines.Message);
}

type LinesAsk = CodeActions["lines"]["params"];

/** An engine answering `lines` from `at`, recording each question; `at` throws for one that fails. */
function linesEngine(
  at: (
    c: LinesAsk["comments"][number],
    head: string,
  ) => CodeActions["lines"]["answer"][number],
  asked: LinesAsk[] = [],
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "lines")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const ask = params as LinesAsk;
      asked.push(ask);
      try {
        const value = ask.comments.map((c) => at(c, ask.head));
        // This fake answers lines only: the caller's T is its answer.
        return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
      } catch {
        return Promise.resolve({ ok: false, status: 503, message: "down" });
      }
    },
  };
}

/** `engine`, noting of each read whether it's for somebody who isn't signed in. */
function counting(engine: Engine.Port, visitors: boolean[]): Engine.Port {
  return {
    ...engine,
    code: (granted, action, params) => {
      visitors.push("visitor" in granted);
      return engine.code(granted, action, params);
    },
  };
}

const down = linesEngine(() => {
  throw new Error("down");
});

/** Where comment `id` is: its line, its first when it has a range, and the commit they're right for. */
function placed(access: Repo.ContextAccess, id: number) {
  const { sql, entity } = access.context;
  const c = PullsSql.selectReviewComment(sql, entity.repoId, id);
  return [c?.line, c?.startLine, c?.commitOid];
}

interface PathsCall {
  readonly ours: string;
  readonly theirs: string;
}

/**
 * An engine answering mergeability's `paths` from `changed` (keyed "ours..theirs"), recording each
 * call; `fail` makes every call refuse.
 */
function pathsEngine(
  changed: ReadonlyMap<string, readonly string[]>,
  calls: PathsCall[],
  fail = false,
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "mergeability")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const ours = String(params["ours"]);
      const theirs = String(params["theirs"]);
      calls.push({ ours, theirs });
      if (fail)
        return Promise.resolve({ ok: false, status: 503, message: "down" });
      const answer: CodeActions["mergeability"]["answer"] = {
        paths: {
          paths: [...(changed.get(ours + ".." + theirs) ?? [])],
          truncated: false,
        },
      };
      // This fake answers mergeability only: the caller's T is its answer.
      return Promise.resolve({ ok: true, value: answer } as Engine.Answer<T>);
    },
  };
}

/** Run one queued step with `engine` as the engine port. */
async function receive(
  access: Repo.ContextAccess,
  message: PullsActor.Message,
  engine: Engine.Port,
): Promise<void> {
  await PullsActor.receive(
    {
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    },
    message,
  );
}

describe("a push to a pull's head", () => {
  it("moves the pull in the push's transaction, then outdates only the comments on lines it changed, in one question", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const changed = comment(access, n, "a.txt", H1, T0 + 1, 3);
      const below = comment(access, n, "a.txt", H1, T0 + 1, 9, {
        startLine: 7,
        startSide: "RIGHT",
      });
      const parent = PullsSql.selectReviewCommentRow(access.context.sql, below);
      const reply = comment(access, n, "a.txt", H1, T0 + 2, 9, {
        inReplyTo: below,
        under: parent ?? null,
      });
      const other = comment(access, n, "b.txt", H1, T0 + 1, 4);
      const onFile = comment(access, n, "a.txt", H1, T0 + 1, null);
      move(access, H1, H2, false, T0 + 10);
      const row = PullsSql.selectRow(access.context.sql, n);
      const queued = lines(access);
      const asked: LinesAsk[] = [];
      // Line 3 became three lines.
      const engine = linesEngine(
        (c) =>
          c.path !== "a.txt"
            ? { start: c.start ?? null, line: c.line }
            : c.line === 3
              ? null
              : {
                  start: typeof c.start === "number" ? c.start + 2 : null,
                  line: c.line + 2,
                },
        asked,
      );
      for (const m of queued) await receive(access, m, engine);
      return {
        n,
        head: row?.headOid,
        revision: row?.revision,
        queued,
        asked: asked.map((a) => [a.base, a.head, a.comments.length]),
        at: [changed, below, reply, other].map((id) => placed(access, id)),
        original: PullsSql.selectReviewComment(
          access.context.sql,
          access.context.entity.repoId,
          below,
        )?.originalLine,
        onFile: current(access, [onFile]).length,
        events: eventTypes(access),
      };
    });
    expect(out.head).toBe(H2);
    expect(out.revision).toBe(2);
    expect(out.events).toContain("pulls.synchronized");
    expect(out.queued).toEqual([
      {
        type: "pulls/lines",
        number: out.n,
        head: H2,
        base: A,
        before: null,
        tries: 0,
      },
    ]);
    expect(out.asked).toEqual([[A, H2, 4]]);
    expect(out.at).toEqual([
      [null, null, H1],
      [11, 9, H2],
      [11, 9, H2],
      [4, null, H2],
    ]);
    expect(out.original).toBe(9);
    expect(out.onFile).toBe(1);
  });

  it("asks from where each was written, so an outdated one comes back with its lines, and an old step writes nothing", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = world(access);
      const right = comment(access, n, "a.txt", H1, T0 + 1, 3);
      const left = comment(access, n, "a.txt", H1, T0 + 1, 5, { side: "LEFT" });
      // From the old side to the new: each end is asked for by itself.
      const across = comment(access, n, "a.txt", H1, T0 + 1, 8, {
        startLine: 6,
        startSide: "LEFT",
      });
      const applied = comment(access, n, "a.txt", H1, T0 + 1, 12, {
        body: "```suggestion\nfoo\nbar\n```",
      });
      PullsSql.setApplied(sql, [applied], H2);
      const asked: LinesAsk[] = [];
      move(access, H1, H2, false, T0 + 10);
      // The head moves again while the engine is asked about this one: nothing is written.
      const [first] = lines(access);
      let moved = false;
      if (first === undefined) throw new Error("no step");
      await receive(
        access,
        first,
        linesEngine(() => {
          if (!moved) move(access, H2, H3, false, T0 + 20);
          moved = true;
          return null;
        }, asked),
      );
      const raced = placed(access, right);
      for (const m of lines(access))
        await receive(
          access,
          m,
          linesEngine(() => null, asked),
        );
      const gone = [right, left, across].map((id) => placed(access, id));
      // The branch is put back.
      move(access, H3, H1, true, T0 + 30);
      for (const m of lines(access))
        await receive(
          access,
          m,
          linesEngine((c) => ({ start: c.start ?? null, line: c.line }), asked),
        );
      const back = [right, left, across].map((id) => placed(access, id));
      // Deleted: the pull keeps its head and nothing is queued.
      move(access, H1, ZERO_OID, false, T0 + 40);
      return { raced, gone, back, asked, deleted: lines(access).length };
    });
    // Each as it was written, and where it was last while it's current: its first commit may be gone.
    const every = (was: string | null) => {
      const one = (side: string, line: number, base: string | null) => ({
        commit: H1,
        base,
        path: "a.txt",
        side,
        start: null,
        line,
        last: was === null ? null : { commit: was, base, start: null, line },
        applied: null,
      });
      return [
        {
          ...one("RIGHT", 12, null),
          applied: { oid: H2, text: "foo\nbar" },
        },
        one("RIGHT", 8, A),
        one("LEFT", 6, A),
        one("LEFT", 5, A),
        one("RIGHT", 3, null),
      ];
    };
    expect(out.asked).toEqual([
      { base: A, head: H2, comments: every(H1) },
      { base: A, head: H3, comments: every(H1) },
      { base: A, head: H1, comments: every(null) },
    ]);
    expect(out.raced).toEqual([3, null, H1]);
    expect(out.gone).toEqual([
      [null, null, H1],
      [null, null, H1],
      [null, null, H1],
    ]);
    expect(out.back).toEqual([
      [3, null, H1],
      [5, null, H1],
      [8, 6, H1],
    ]);
    expect(out.deleted).toBe(0);
  });

  it("is done for a pull request merged right after the push, and once for pushes in a row", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const id = comment(access, n, "a.txt", H1, T0 + 1);
      move(access, H1, H2, false, T0 + 10);
      move(access, H2, H3, false, T0 + 11);
      const steps = lines(access);
      access.context.sql.exec(
        "UPDATE pulls SET merged_at = 1, merged_oid = ? WHERE number = ?",
        H3,
        n,
      );
      const asked: LinesAsk[] = [];
      for (const m of steps)
        await receive(
          access,
          m,
          linesEngine(() => ({ start: null, line: 4 }), asked),
        );
      return {
        steps: steps.map((m) => m.head).sort(),
        asked: asked.map((a) => a.head),
        at: placed(access, id),
      };
    });
    expect(out.steps).toEqual([H2, H3]);
    expect(out.asked).toEqual([H3]);
    expect(out.at).toEqual([4, null, H3]);
  });

  it("takes over what pulls/outdate had queued, by itself or in a group, and gives an old line its base", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = world(access);
      const old = comment(access, n, "a.txt", H1, T0 + 1, 3, { side: "LEFT" });
      const next = comment(access, n, "a.txt", H1, T0 + 1, 3);
      // A reply as it was stored: on the head and the line of the moment.
      const reply = comment(access, n, "a.txt", H2, T0 + 2, 9, {
        side: "LEFT",
        inReplyTo: old,
      });
      sql.exec("DELETE FROM actor_queue");
      sql.exec("ALTER TABLE review_comments DROP COLUMN original_base_oid");
      const outdate = {
        type: "pulls/outdate",
        numbers: [n],
        before: H1,
        after: H2,
      };
      const step = (message: object, messageId: number) => ({
        message,
        messageId,
        priority: 1,
      });
      const kept = { type: "pulls/sweep" };
      const queue = (type: string, payload: object) =>
        sql.exec(
          "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES (?, ?, 1, 1, 1)",
          type,
          JSON.stringify(payload),
        );
      queue("pulls/outdate", outdate);
      queue("queue/group", { steps: [step(outdate, 1), step(kept, 2)] });
      queue("queue/group", { steps: [step({ ...outdate, after: H3 }, 3)] });
      queue("queue/group", { steps: [step({ ...outdate, after: H3 }, 4)] });
      sql.exec(linesFollow);
      return {
        n,
        queued: sql
          .exec<{ type: string; payload: string }>(
            "SELECT type, payload FROM actor_queue ORDER BY type",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
        bases: [old, next, reply].map(
          (id) =>
            sql
              .exec<{ base: string | null }>(
                "SELECT original_base_oid AS base FROM review_comments WHERE comment_id = ?",
                id,
              )
              .one().base,
        ),
        reply: PullsSql.selectReviewCommentRow(sql, reply),
        kept: step(kept, 2),
      };
    });
    expect(out.queued).toEqual([
      {
        type: "pulls/lines",
        number: out.n,
        head: H1,
        base: A,
        before: null,
        tries: 0,
      },
      { steps: [out.kept] },
    ]);
    expect(out.bases).toEqual([A, null, A]);
    expect(out.reply).toMatchObject({ originalCommitOid: H1, originalLine: 3 });
  });

  it("clears a removed commit's hunks from its threads alone, wherever their lines have got to", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = world(access);
      const first = comment(access, n, "a.txt", H1, T0 + 1);
      // As replies were once stored: its thread's hunk, and the head of the moment as its own commit.
      const reply = comment(access, n, "a.txt", H2, T0 + 2, 3, {
        inReplyTo: first,
      });
      const followed = comment(access, n, "a.txt", H3, T0 + 3);
      PullsSql.placeLines(
        sql,
        new Map([[followed, { line: 4, startLine: null }]]),
        H1,
      );
      const counted = PullsSql.countHunksAt(sql, JSON.stringify([H1]));
      PullsSql.clearHunksAt(sql, JSON.stringify([H1]));
      return {
        counted,
        hunks: [first, reply, followed].map(
          (id) => PullsSql.selectReviewCommentRow(sql, id)?.diffHunk !== "",
        ),
      };
    });
    expect(out).toEqual({ counted: 2, hunks: [false, false, true] });
  });

  it("looks at a page of comments a step, newest first, one question each", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const ids = Array.from({ length: PullsLines.PAGE + 1 }, (_, i) =>
        comment(access, n, `${String(i % 7)}.txt`, H1, T0 + 1),
      );
      move(access, H1, H2, false, T0 + 10);
      const asked: LinesAsk[] = [];
      const steps: PullsLines.Message[] = [];
      for (let m = lines(access)[0]; m !== undefined; m = lines(access)[0]) {
        steps.push(m);
        await receive(
          access,
          m,
          linesEngine((c) => ({ start: null, line: c.line + 1 }), asked),
        );
      }
      return {
        before: steps.map((m) => m.before),
        second: ids[1],
        asked: asked.map((a) => a.comments.length),
        moved: ids.filter((id) => placed(access, id)[0] === 4).length,
      };
    });
    expect(out.before).toEqual([null, out.second]);
    expect(out.asked).toEqual([PullsLines.PAGE, 1]);
    expect(out.moved).toBe(PullsLines.PAGE + 1);
  });

  it("dismisses approvals where the base's rule dismisses stale ones, and a failing read retries then outdates what it couldn't place", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = world(access);
      Rules.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: true,
            lastPush: false,
            codeOwners: false,
          },
          checks: null,
          mergeQueue: null,
        },
        OWNER,
        T0,
      );
      PullsSql.insertReview(sql, {
        reviewId: 900,
        number: n,
        author: { accountId: PERSON, ownerId: null },
        authorRelation: "collaborator",
        state: "APPROVED",
        body: "",
        revision: 1,
        commitOid: H1,
        teams: [],
        act: actOf(PERSON),
        at: T0 + 1,
        reach: null,
      });
      const onA = comment(access, n, "a.txt", H1, T0 + 1);
      move(access, H1, H2, false, T0 + 10);
      const state = sql
        .exec<{ state: string }>(
          "SELECT state FROM reviews WHERE review_id = 900",
        )
        .one().state;
      // Each failed read queues the next try 30 s on; the last outdates what isn't known to be right.
      const tries: number[] = [];
      for (let i = 0; i <= PullsLines.TRIES; i++)
        for (const m of lines(access)) {
          tries.push(m.tries);
          await receive(access, m, down);
        }
      return {
        state,
        tries,
        current: current(access, [onA]),
      };
    });
    expect(out.state).toBe("DISMISSED");
    expect(out.tries).toEqual([0, 1, 2, 3, 4]);
    expect(out.current).toEqual([]);
  });

  it("a commit of only issues/ after an approval is a commit like any other: the approval and the checks were for the head before", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = world(access);
      Rules.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: true,
            lastPush: false,
            codeOwners: false,
          },
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
          mergeQueue: null,
        },
        OWNER,
        T0,
      );
      const look = () => {
        const gate = MergeOps.gate(
          access,
          { acting: null, past: [], reviewers: ALL_WRITE },
          n,
        );
        return {
          head: gate.head,
          revision: PullsSql.selectRow(sql, n)?.revision,
          approvals: gate.approvals,
          check: gate.requiredChecks[0]?.state,
        };
      };
      CiOps.createStatus(
        access,
        acting(AGENT, "write", OWNER),
        H1,
        { state: "success", context: "ci/test" },
        T0 + 1,
      );
      PullsOps.submitReview(
        access,
        acting(PERSON, "write"),
        n,
        { event: "APPROVE", body: "", commitOid: H1 },
        T0 + 2,
      );
      const before = look();
      access.context.storage.transactionSync(() => {
        RefsOps.apply(
          access,
          [
            {
              name: "refs/heads/topic",
              old: H1,
              new: H2,
              forced: false,
              changed: {
                paths: ["issues/ship-it.md"],
                reverted: [],
                oids: null,
                truncated: false,
              },
            },
          ],
          push,
          T0 + 3,
          true,
        );
      });
      return { before, after: look() };
    });
    expect(out.before).toEqual({
      head: H1,
      revision: 1,
      approvals: [PERSON],
      check: "success",
    });
    expect(out.after).toEqual({
      head: H2,
      revision: 2,
      approvals: [],
      check: "pending",
    });
  });

  it("keeps a workflow job's people on the pull it opens and the revision it pushes, and the gate weighs them", async () => {
    // P pushed the commit the run is for; Q ran it again.
    const P = PERSON;
    const Q = OTHER;
    const runPeople = [Q, P];
    /** What the run's job does: Q's running it again set it off, and P's push that. */
    const jobOf = (access: Repo.ContextAccess): Issues.Acting => {
      const { sql } = access.context;
      const pushed = ActsSql.put(sql, actOf(P));
      return recorded({
        actor: { accountId: JOB_ID, ownerId: null },
        role: "write",
        relation: "none",
        act: {
          ...Acts.nobody,
          accountId: JOB_ID,
          role: "write",
          credential: { ...Acts.nobody.credential, kind: "job", scopes: null },
          job: { runId: 1, jobId: 1 },
          cause: ActsSql.put(sql, actOf(Q, null, { cause: pushed })),
        },
      });
    };
    const approve = (
      access: Repo.ContextAccess,
      number: number,
      reviewer: number,
      revision: number,
    ): void =>
      PullsSql.insertReview(access.context.sql, {
        reviewId: 1000 + reviewer * 10 + revision + number * 1000,
        number,
        author: { accountId: reviewer, ownerId: null },
        authorRelation: "collaborator",
        state: "APPROVED",
        body: "",
        revision,
        commitOid: revision === 1 ? H1 : H2,
        teams: [],
        act: actOf(reviewer),
        at: T0 + revision,
        reach: null,
      });
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const who = { acting: null, past: [], reviewers: ALL_WRITE };
      const rule = (lastPush: boolean) =>
        Rules.put(
          sql,
          "main",
          {
            ...Protection.MIGRATED,
            reviews: {
              count: 1,
              dismissStale: false,
              lastPush,
              codeOwners: false,
            },
            checks: null,
            mergeQueue: null,
          },
          OWNER,
          T0,
        );
      rule(false);
      // The job opens one pull; the people its run acts for approve it, and so does the owner.
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/bot', ?)", H3);
      const opened = PullsOps.openPull(
        access,
        jobOf(access),
        {
          create: {
            title: "Bump",
            head: { ref: "bot", oid: H3, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      approve(access, opened, P, 1);
      approve(access, opened, Q, 1);
      const byTheRun = MergeOps.gate(access, who, opened).approvals;
      approve(access, opened, OWNER, 1);
      const withOwner = MergeOps.gate(access, who, opened).approvals;
      // Someone else's pull, whose head the job pushes: with the last push held to it, its people
      // don't approve it either.
      rule(true);
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)",
        H1,
      );
      const theirs = PullsOps.openPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          create: {
            title: "Topic",
            head: { ref: "topic", oid: H1, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      access.context.storage.transactionSync(() => {
        const [r] = RefsOps.apply(
          access,
          [{ name: "refs/heads/topic", old: H1, new: H2, forced: false }],
          {
            act: jobOf(access).act,
            reason: "push",
            session: null,
          },
          T0 + 5,
          true,
        );
        expect(r?.ok).toBe(true);
      });
      approve(access, theirs, P, 2);
      approve(access, theirs, Q, 2);
      const pushedByTheRun = MergeOps.gate(access, who, theirs).approvals;
      approve(access, theirs, OWNER, 2);
      return {
        openedBy: PullsSql.selectPusher(sql, opened, 1),
        pushedBy: PullsSql.selectPusher(sql, theirs, 2),
        byTheRun,
        withOwner,
        pushedByTheRun,
        pushedWithOwner: MergeOps.gate(access, who, theirs).approvals,
      };
    });
    expect(out.openedBy).toEqual({
      accountId: null,
      countsAs: null,
      runPeople,
    });
    expect(out.pushedBy).toEqual({
      accountId: null,
      countsAs: null,
      runPeople,
    });
    expect(out.byTheRun).toEqual([]);
    expect(out.withOwner).toEqual([OWNER]);
    expect(out.pushedByTheRun).toEqual([]);
    expect(out.pushedWithOwner).toEqual([OWNER]);
  });
});

describe("a comment on a whole file, when the pull's head or base moves", () => {
  /** The queued pulls/files messages, in order, taken off the queue. */
  const files = (access: Repo.ContextAccess): PullsFiles.Message[] =>
    access.context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'pulls/files' RETURNING payload",
      )
      .toArray()
      .map((r) => JSON.parse(r.payload) as PullsFiles.Message);

  it("stays when the push changes the file, and is outdated once the pull no longer changes it", async () => {
    const out = await withCollab(async (access) => {
      const { sql, entity } = access.context;
      const n = world(access);
      const onFile = comment(access, n, "a.txt", H1, T0 + 1, null);
      const onLine = comment(access, n, "a.txt", H1, T0 + 1);
      const calls: PathsCall[] = [];
      const engine = pathsEngine(
        new Map([
          [H1 + ".." + H2, ["a.txt"]],
          [H2 + ".." + H3, ["a.txt"]],
          // What the pull changes, from main: a.txt at H2, and not at H3.
          [A + ".." + H2, ["a.txt", "b.txt"]],
          [A + ".." + H3, ["b.txt"]],
        ]),
        calls,
      );
      const read = (id: number) => {
        const c = PullsSql.selectReviewComment(sql, entity.repoId, id);
        return [c?.subject, c?.line, c?.originalLine, c?.outdated];
      };
      const before = [read(onFile), read(onLine)];
      move(access, H1, H2, false, T0 + 10);
      for (const m of files(access)) await receive(access, m, engine);
      for (const m of lines(access))
        await receive(
          access,
          m,
          linesEngine(() => null),
        );
      const changed = [read(onFile), read(onLine)];
      sql.exec("DELETE FROM actor_queue");
      move(access, H2, H3, false, T0 + 20);
      for (const m of files(access)) await receive(access, m, engine);
      for (const m of lines(access))
        await receive(
          access,
          m,
          linesEngine(() => null),
        );
      const gone = read(onFile);
      // Nothing current is left on a file, so the next push asks nothing about files.
      move(access, H3, H1, true, T0 + 30);
      return { before, changed, gone, after: files(access) };
    });
    expect(out.before).toEqual([
      ["file", null, null, false],
      ["line", 3, 3, false],
    ]);
    expect(out.changed).toEqual([
      ["file", null, null, false],
      ["line", null, 3, true],
    ]);
    expect(out.gone).toEqual(["file", null, null, true]);
    expect(out.after).toEqual([]);
  });

  it("is looked at once submitted, when it was drafted before a push that took its file out", async () => {
    const out = await withCollab(async (access) => {
      const { sql, entity } = access.context;
      const n = world(access);
      const person = acting(PERSON, "write");
      PullsOps.submitReview(access, person, n, { body: "" }, T0 + 1);
      PullsOps.addPendingComment(
        access,
        person,
        n,
        { path: "a.txt", line: null, body: "Move this?" },
        T0 + 1,
      );
      const id =
        PullsOps.pendingReview(access, person, n)?.comments[0]?.commentId ?? 0;
      move(access, H1, H2, false, T0 + 10);
      // A draft is its author's alone: the push has no comment to look at.
      const pushed = files(access).length;
      PullsOps.submitPending(access, person, n, "COMMENT", "", T0 + 20);
      const asked = files(access);
      const engine = pathsEngine(new Map([[A + ".." + H2, ["b.txt"]]]), []);
      for (const m of asked) await receive(access, m, engine);
      const outdated = PullsSql.selectReviewComment(
        sql,
        entity.repoId,
        id,
      )?.outdated;
      // A reply is where its thread is: outdated from the start.
      const reply = PullsOps.commentOnLine(
        access,
        person,
        n,
        { path: "", line: 1, body: "Moved.", inReplyTo: id },
        T0 + 30,
      );
      return { pushed, asked: asked.length, outdated, reply: reply.outdated };
    });
    expect(out).toEqual({ pushed: 0, asked: 1, outdated: true, reply: true });
  });

  it("is looked at when the base changes; a step the head has moved past writes nothing, and a failing read gives up without outdating", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = world(access);
      const onFile = comment(access, n, "a.txt", H1, T0 + 1, null);
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/next', ?)",
        H3,
      );
      PullsOps.editPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          number: n,
          patch: { base: { ref: "next", oid: H3, repoId: 1001 } },
          mentions: [],
        },
        T0 + 5,
      );
      const rebased = files(access);
      // The head moves while the engine is asked about the one before.
      const slow = pathsEngine(new Map(), []);
      for (const m of rebased)
        await receive(access, m, {
          ...slow,
          code<T>(g: CodeGranted, a: CodeAction, p: Engine.Params) {
            move(access, H1, H2, false, T0 + 10);
            return slow.code<T>(g, a, p);
          },
        });
      const past = current(access, [onFile]);
      const tries: number[] = [];
      for (let i = 0; i <= PullsFiles.TRIES; i++)
        for (const m of files(access)) {
          tries.push(m.tries);
          await receive(access, m, pathsEngine(new Map(), [], true));
        }
      return {
        rebased,
        n,
        onFile,
        past,
        tries,
        failed: current(access, [onFile]),
      };
    });
    expect(out.rebased).toEqual([
      { type: "pulls/files", number: out.n, tries: 0 },
    ]);
    expect(out.past).toEqual([out.onFile]);
    expect(out.tries).toEqual([0, 1, 2, 3, 4]);
    expect(out.failed).toEqual([out.onFile]);
  });
});

describe("the threads a page draws on the diff, just after a push", () => {
  it("are on their lines at the new head before pulls/lines has run, and outdated where that can't be said", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      PullsOps.submitReview(
        access,
        acting(PERSON, "write"),
        n,
        {
          event: "COMMENT",
          comments: [
            { path: "a.txt", line: 3, body: "One." },
            { path: "a.txt", line: 9, startLine: 8, body: "Two." },
            { path: "a.txt", line: null, body: "All of it." },
          ],
        },
        T0 + 1,
      );
      const read = (): readonly Pulls.ReviewThreadVal[] =>
        PullsOps.threads(access, null, n, 0, 100, "asc").items;
      const placed = async (
        head: string,
        engine: Engine.Port,
        visitor = false,
      ): Promise<unknown[]> =>
        (
          await PullsLines.placeThreads(
            {
              ...access.context,
              ports: { ...access.context.ports, engine },
            },
            n,
            head,
            read(),
            visitor,
          )
        ).map((t) => [
          t.outdated,
          ...t.comments.map((c) => [c.startLine, c.line, c.commitOid]),
        ]);
      const visitors: boolean[] = [];
      const asked: LinesAsk[] = [];
      // Line 3 was changed; the rest went down two.
      const engine = linesEngine(
        (c) =>
          c.line === 3
            ? null
            : {
                line: c.line + 2,
                start: typeof c.start === "number" ? c.start + 2 : null,
              },
        asked,
      );
      const before = await placed(H1, engine);
      const unasked = asked.length;
      move(access, H1, H2, false, T0 + 10);
      return {
        before,
        unasked,
        after: await placed(H2, engine),
        asked: asked.length,
        visitor: [
          await placed(H2, counting(engine, visitors), true),
          await placed(H2, counting(engine, visitors)),
        ],
        visitors,
        passed: await placed(H1, engine),
        down: await placed(H2, down),
        stored: read().map((t) => t.comments[0]?.line),
      };
    });
    expect(out.before).toEqual([
      [false, [null, 3, H1]],
      [false, [8, 9, H1]],
      [false, [null, null, H1]],
    ]);
    expect(out.unasked).toBe(0);
    expect(out.after).toEqual([
      [true, [null, null, H1]],
      [false, [10, 11, H2]],
      [false, [null, null, H1]],
    ]);
    expect(out.asked).toBe(1);
    // For somebody who isn't signed in the same, and the engine hears whose read it is.
    expect(out.visitor).toEqual([out.after, out.after]);
    expect(out.visitors).toEqual([true, false]);
    // A page that drew the last head, whose lines are still its own.
    expect(out.passed).toEqual(out.before);
    expect(out.down).toEqual([
      [true, [null, null, H1]],
      [true, [null, null, H1]],
      [false, [null, null, H1]],
    ]);
    expect(out.stored).toEqual([3, 9, null]);
  });
});

describe("a pending review, when somebody pushes halfway through it", () => {
  it("places its drafts at the head its page draws in one question, storing nothing", async () => {
    const out = await withCollab(async (access) => {
      const n = world(access);
      const person = acting(PERSON, "write");
      PullsOps.submitReview(
        access,
        person,
        n,
        {
          comments: [
            { path: "a.txt", line: 3, body: "One." },
            { path: "a.txt", line: 9, startLine: 8, body: "Two." },
            { path: "a.txt", line: 4, side: "LEFT", body: "Three." },
            { path: "a.txt", line: null, body: "All of it." },
          ],
        },
        T0 + 1,
      );
      const read = (): Pulls.PendingReviewVal => {
        const p = PullsOps.pendingReview(access, person, n);
        if (p === undefined) throw new Error("no pending review");
        return p;
      };
      const placedAt = async (
        head: string,
        engine: Engine.Port,
      ): Promise<unknown[]> =>
        (
          await PullsLines.placeDrafts(
            {
              ...access.context,
              ports: { ...access.context.ports, engine },
            },
            n,
            head,
            read(),
          )
        ).comments.map((c) => c.at);
      const asked: LinesAsk[] = [];
      // Line 3 was changed; the rest went down two.
      const engine = linesEngine(
        (c) =>
          c.line === 3
            ? null
            : {
                line: c.line + 2,
                start: typeof c.start === "number" ? c.start + 2 : null,
              },
        asked,
      );
      const before = await placedAt(H1, engine);
      const unasked = asked.length;
      move(access, H1, H2, false, T0 + 10);
      const unplaced = read().comments.map((c) => c.at);
      const after = await placedAt(H2, engine);
      return {
        before,
        unasked,
        unplaced,
        after,
        asked: asked.map((a) => [
          a.head,
          a.comments.map((c) => [c.commit, c.base, c.line]),
        ]),
        // The head moved past the page's, and an engine that can't say.
        passed: await placedAt(H1, engine),
        down: await placedAt(H2, down),
        stored: read().comments.map((c) => c.line),
      };
    });
    expect(out.before).toEqual([
      { line: 3, startLine: null },
      { line: 9, startLine: 8 },
      { line: 4, startLine: null },
      null,
    ]);
    expect(out.unasked).toBe(0);
    expect(out.unplaced).toEqual([null, null, null, null]);
    expect(out.after).toEqual([
      null,
      { line: 11, startLine: 10 },
      { line: 6, startLine: null },
      null,
    ]);
    expect(out.asked).toEqual([
      [
        H2,
        [
          [H1, null, 3],
          [H1, null, 9],
          [H1, A, 4],
        ],
      ],
    ]);
    expect(out.passed).toEqual([null, null, null, null]);
    expect(out.down).toEqual([null, null, null, null]);
    expect(out.stored).toEqual([3, 9, 4, null]);
  });

  it("takes a draft on the new head, each submitted on the commit it was written on, and none on a head that's gone by", async () => {
    const out = await withCollab((access) => {
      const { sql, entity } = access.context;
      const n = world(access);
      const person = acting(PERSON, "write");
      PullsOps.submitReview(
        access,
        person,
        n,
        { comments: [{ path: "a.txt", line: 3, body: "Before." }] },
        T0 + 1,
      );
      move(access, H1, H2, false, T0 + 10);
      const add = (line: number, commitOid?: string): void => {
        PullsOps.addPendingComment(
          access,
          person,
          n,
          { path: "a.txt", line, body: "After.", commitOid },
          T0 + 11,
        );
      };
      add(5, H2);
      add(6, H1);
      add(7);
      const statusOf = (act: () => void): number => {
        try {
          act();
        } catch (e) {
          return e instanceof HttpError ? e.status : 0;
        }
        return 200;
      };
      const elsewhere = statusOf(() => {
        add(8, H3);
      });
      const drafts = PullsOps.pendingReview(access, person, n)?.comments ?? [];
      lines(access);
      PullsOps.submitPending(access, person, n, "COMMENT", "", T0 + 20);
      return {
        elsewhere,
        drafts: drafts.map((c) => [c.line, c.commitOid, c.at?.line ?? null]),
        posted: drafts.map((c) => {
          const at = PullsSql.selectReviewComment(
            sql,
            entity.repoId,
            c.commentId,
          );
          return [at?.line, at?.originalCommitOid];
        }),
        // Those written before the push are looked at, now they're posted.
        steps: lines(access).length,
      };
    });
    expect(out.elsewhere).toBe(409);
    expect(out.drafts).toEqual([
      [3, H1, null],
      [5, H2, 5],
      [6, H1, null],
      [7, H1, null],
    ]);
    expect(out.posted).toEqual([
      [3, H1],
      [5, H2],
      [6, H1],
      [7, H1],
    ]);
    expect(out.steps).toBe(1);
  });

  it("comes back from a discard with each draft on its own commit, and one on a whole file too", async () => {
    const out = await withCollab((access) => {
      const n = world(access);
      const person = acting(PERSON, "write");
      const { reviewId } = PullsOps.submitReview(
        access,
        person,
        n,
        { comments: [{ path: "a.txt", line: null, body: "All of it." }] },
        T0 + 1,
      );
      move(access, H1, H2, false, T0 + 10);
      PullsOps.addPendingComment(
        access,
        person,
        n,
        { path: "a.txt", line: 5, body: "After.", commitOid: H2 },
        T0 + 11,
      );
      PullsOps.discardPending(access, person, n, T0 + 12);
      PullsOps.restoreVersion(
        access,
        person,
        { thingId: "pending/" + String(reviewId), version: 1 },
        T0 + 13,
      );
      return PullsOps.pendingReview(access, person, n)?.comments.map((c) => [
        c.line,
        c.commitOid,
      ]);
    });
    expect(out).toEqual([
      [null, H1],
      [5, H2],
    ]);
  });

  it("is on one of the pull's heads, now or earlier, whether it's sent at once or begun as a draft", async () => {
    const out = await withCollab((access) => {
      const n = world(access);
      move(access, H1, H2, false, T0 + 10);
      const on = (
        commitOid: string | undefined,
        event: "COMMENT" | undefined,
      ): string | number => {
        try {
          const r = PullsOps.submitReview(
            access,
            acting(PERSON, "write"),
            n,
            { event, body: "Seen.", commitOid },
            T0 + 11,
          );
          if (event === undefined)
            PullsOps.discardPending(
              access,
              acting(PERSON, "write"),
              n,
              T0 + 12,
            );
          return r.commitOid;
        } catch (e) {
          return e instanceof HttpError ? e.status : 0;
        }
      };
      return (["COMMENT", undefined] as const).map((event) =>
        [undefined, H2, H1, H3, A].map((commit) => on(commit, event)),
      );
    });
    expect(out).toEqual([
      [H2, H2, H1, 422, 422],
      [H2, H2, H1, 422, 422],
    ]);
  });

  it("takes no more drafts on a pending review whose commit was never the pull's head, but those on the head", async () => {
    const out = await withCollab((access) => {
      const n = world(access);
      const person = acting(PERSON, "write");
      PullsSql.insertPendingReview(
        access.context.sql,
        n,
        person.actor,
        "So far.",
        H3,
        T0 + 1,
      );
      const add = (commitOid: string | undefined): number => {
        try {
          PullsOps.addPendingComment(
            access,
            person,
            n,
            { path: "a.txt", line: 3, body: "Here.", commitOid },
            T0 + 2,
          );
          return 200;
        } catch (e) {
          return e instanceof HttpError ? e.status : 0;
        }
      };
      const added = [add(undefined), add(H3), add(H1)];
      const sent = PullsOps.submitPending(
        access,
        person,
        n,
        "COMMENT",
        "",
        T0 + 3,
      ).state;
      return { added, sent };
    });
    expect(out).toEqual({ added: [422, 422, 200], sent: "COMMENTED" });
  });
});

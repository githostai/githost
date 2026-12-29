// The pulls aspect's ops and storage over real DO SQL: opening (shared numbers), reviews and the
// decision, stale approvals on a push, pending reviews, threads, waiting-on, merging, and undo.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import reviewCounts from "../migrations/pulls/0017-review-counts.sql";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  Granted,
} from "@githost/engine/contract";
import { AGENT_IDS, MODS_ID } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import { describe, expect, it } from "vitest";
import { OLDEST_FIRST } from "../src/issues/comment-order.ts";
import * as GoalsSql from "../src/goals/goals-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesListSql from "../src/issues/issues-list-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import { withHunks } from "../src/pulls/pulls-hunks.ts";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsParse from "../src/pulls/pulls-parse.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import * as Pulls from "../src/pulls/pulls.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as Path from "../src/merge-queue/merge-queue-path.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import * as Rules from "./fixtures/rules.ts";
import {
  ALL_WRITE,
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  eventTypes,
  queued,
  toldOf,
  thrown,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const owner = acting(OWNER, "admin");
const agent = acting(AGENT, "write", OWNER);
const reader = acting(OTHER, "read");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const ZERO = "0".repeat(40);
/** Rows one listed pull's status may read, its list row included (GET /pulls?status=true). */
const MAX_STATUS_ROWS = 60;

/** A pending comment's new text, naming no one. */
function drafted(body: string): {
  readonly body: string;
  readonly mentions: readonly Repo.AccountId[];
  readonly reach: ReadonlyMap<Repo.AccountId, "now" | "send">;
} {
  return { body, mentions: [], reach: new Map() };
}

function open(
  access: Repo.ContextAccess,
  head = "feature",
  draft = false,
  by = agent,
): Pulls.Stored {
  return PullsOps.openPull(
    access,
    by,
    {
      create: {
        title: "Wrap the header",
        head: { ref: head, oid: B, repoId: 1001 },
        base: { ref: "main", oid: A, repoId: 1001 },
        draft,
      },
      mentions: [],
    },
    T0,
  );
}

describe("pulls: opening", () => {
  it("takes the next number of the one sequence and refuses a second pull for the same branches", async () => {
    const out = await withCollab((access) => {
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      const pull = open(access);
      return {
        issue: issue.number,
        pull,
        again: thrown(() => open(access)).status,
        same: thrown(() =>
          PullsOps.openPull(
            access,
            agent,
            {
              create: {
                title: "x",
                head: { ref: "main", oid: B, repoId: 1001 },
                base: { ref: "main", oid: A, repoId: 1001 },
              },
              mentions: [],
            },
            T0,
          ),
        ).status,
        types: eventTypes(access),
      };
    });
    expect(out.issue).toBe(1);
    expect(out.pull.number).toBe(2);
    expect(out.pull.issue.isPull).toBe(true);
    expect(out.pull.issue.author).toEqual({ accountId: AGENT, ownerId: OWNER });
    expect(out.pull.waitingOn).toEqual({ kind: "reviewers", accounts: [] });
    expect(out.pull.mergeable).toBe("unknown");
    expect(out.again).toBe(422);
    expect(out.same).toBe(422);
    expect(out.types).toEqual(["issues.opened", "pulls.opened"]);
  });

  it("keeps the open issues the repository's header counts, and never a pull", async () => {
    const counts = await withCollab((access) => {
      const { sql } = access.context;
      const now = (): number =>
        IssuesListSql.selectStateCounts(sql, "issues").open;
      const seen: number[] = [now()];
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      seen.push(now());
      open(access, "one");
      seen.push(now());
      IssuesOps.editIssue(
        access,
        owner,
        { number: 1, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      seen.push(now());
      return seen;
    });
    // None; the issue; the pull isn't one; the issue closes.
    expect(counts).toEqual([0, 1, 1, 0]);
  });

  it("counts open pulls as they open, close, reopen and merge, and never an issue", async () => {
    const counts = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/one', ?)", B);
      const seen: number[] = [IssuesSql.countOpenPulls(sql)];
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      const a = open(access, "one").number;
      const b = open(access, "two").number;
      seen.push(IssuesSql.countOpenPulls(sql));
      const state = (number: number, to: "open" | "closed"): void => {
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state: to }, mentions: [] },
          T0 + 1,
        );
        seen.push(IssuesSql.countOpenPulls(sql));
      };
      state(a, "closed");
      state(a, "closed");
      state(1, "closed");
      state(a, "open");
      PullsOps.recordMerged(
        access,
        owner,
        b,
        {
          at: T0 + 2,
          by: owner.actor,
          oid: B,
          method: "merge",
        },
        null,
      );
      seen.push(IssuesSql.countOpenPulls(sql));
      return seen;
    });
    // None; two pulls (the issue isn't one); a closes; closing it again moves nothing; the issue
    // closing moves nothing; a reopens; b merges.
    expect(counts).toEqual([0, 2, 1, 1, 1, 2, 1]);
  });

  it("makes a draft wait on its author, and ready for review hands it to reviewers", async () => {
    const out = await withCollab((access) => {
      const n = open(access, "feature", true).number;
      const before = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const after = PullsOps.editPull(
        access,
        agent,
        { number: n, patch: { draft: false }, mentions: [] },
        T0 + 1,
      ).waitingOn;
      return { before, after };
    });
    expect(out.before).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.after.kind).toBe("reviewers");
  });

  it("keeps what whoever merges ticked when the agent rewrites its description (githost#1057)", async () => {
    const LIST = "### Before you merge\n\n- [ ] Set the key\n- [ ] Tell Maja";
    const TICKED = LIST.replace("[ ] Set", "[x] Set");
    const out = await withCollab((access) => {
      const { number } = open(access);
      let at = T0;
      const edit = (who: typeof agent, patch: Pulls.Patch) =>
        PullsOps.editPull(access, who, { number, patch, mentions: [] }, ++at)
          .issue.body;
      edit(agent, { body: `Closes #1.\n\n${LIST}` });
      edit(owner, { body: `Closes #1.\n\n${TICKED}` });
      return [
        edit(agent, { body: `Closes #2.\n\n${LIST}`, mergeLists: {} }),
        edit(agent, { body: "Closes #3.", mergeLists: {} }),
        // GitHub's own edit replaces what's there.
        edit(agent, { body: "Closes #4." }),
      ];
    });
    expect(out).toEqual([
      `Closes #2.\n\n${TICKED}`,
      `Closes #3.\n\n${TICKED}`,
      "Closes #4.",
    ]);
  });
});

describe("pulls: a reviewer's subscription", () => {
  it("keeps that an agent asked for a review hasn't read that yet, apart from an assignment (githost#756)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const other = AGENT_IDS + 8;
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [other, PERSON], teams: [], mode: "add" },
        T0 + 1,
      );
      return {
        other,
        review: IssuesSql.selectHandedHeard(sql, "review", n, other),
        assigned: IssuesSql.selectHandedHeard(sql, "assigned", n, other),
        person: IssuesSql.selectHandedHeard(sql, "review", n, PERSON),
      };
    });
    expect(out.review).toEqual({ accountId: out.other, heard: null });
    expect(out.assigned).toBeUndefined();
    expect(out.person).toBeUndefined();
  });

  it("subscribes whoever is asked for a review, and whoever gives one, as on GitHub", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const reason = (id: number): string | undefined =>
        IssuesSql.selectSubscription(sql, n, id)?.reason;
      const before = { person: reason(PERSON), owner: reason(OWNER) };
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "add" },
        T0 + 1,
      );
      const asked = reason(PERSON);
      // The owner wasn't asked: its review subscribes it.
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "Why two headers?" },
        T0 + 2,
      );
      // One that unsubscribed stays so: being asked again doesn't undo its own act.
      IssuesSql.watchIssue(sql, n, PERSON, false, T0 + 3);
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "remove" },
        T0 + 4,
      );
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [PERSON], teams: [], mode: "add" },
        T0 + 5,
      );
      return {
        before,
        asked,
        person: IssuesSql.selectSubscription(sql, n, PERSON),
        owner: reason(OWNER),
      };
    });
    expect(out.before).toEqual({ person: undefined, owner: undefined });
    expect(out.asked).toBe("review");
    expect(out.owner).toBe("review");
    expect(out.person).toMatchObject({ subscribed: false, reason: "manual" });
  });
});

describe("pulls: opening by branch name", () => {
  it("reads this repository's tips when the oids are left out, and refuses what it can't read", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?), ('refs/heads/named', ?)",
        A,
        C,
      );
      const asked = (head: Pulls.BranchAsked, base: Pulls.BranchAsked) => () =>
        PullsOps.openPull(
          access,
          agent,
          { create: { title: "By name", head, base }, mentions: [] },
          T0,
        );
      const pull = asked(
        { ref: "named", repoId: 1001 },
        { ref: "main", repoId: 1001 },
      )();
      return {
        head: pull.head.oid,
        base: pull.base.oid,
        noBranch: thrown(
          asked(
            { ref: "missing", repoId: 1001 },
            { ref: "main", repoId: 1001 },
          ),
        ).message,
        forkNoOid: thrown(
          asked({ ref: "named", repoId: 2002 }, { ref: "main", repoId: 1001 }),
        ).message,
        moved: thrown(
          asked(
            { ref: "named", oid: B, repoId: 1001 },
            { ref: "main", repoId: 1001 },
          ),
        ).status,
        foreignBase: thrown(
          asked(
            { ref: "named", oid: B, repoId: 1001 },
            { ref: "main", oid: A, repoId: 2002 },
          ),
        ).message,
      };
    });
    expect(out.head).toBe(C);
    expect(out.base).toBe(A);
    expect(out.noBranch).toBe("head branch missing doesn't exist");
    expect(out.forkNoOid).toBe(
      "head.oid is required for a branch of another repository",
    );
    expect(out.moved).toBe(409);
    expect(out.foreignBase).toBe("base must be a branch of this repository");
  });
});

describe("pulls: reviews", () => {
  it("refuses a new reviewer's verdict past the reviewers the gate weighs; a comment, or one who has a verdict, still goes", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      // MAX_VERDICTS others' approvals, as rows, each a writer's: the gate weighs them all and no more.
      const act = ActsSql.put(sql, actOf(OTHER));
      for (let i = 0; i < PullsSql.MAX_VERDICTS; i++)
        sql.exec(
          "INSERT INTO reviews (review_id, number, author_id, author_relation, state, revision, commit_oid, submitted_at, updated_at, act) " +
            "VALUES (?, ?, ?, 'collaborator', 'APPROVED', 1, ?, ?, ?, ?)",
          500_000 + i,
          n,
          900_000 + i,
          B,
          T0,
          T0,
          act,
        );
      const approve = () =>
        PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 1);
      const refused = thrown(approve);
      const comment = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "Looks fine." },
        T0 + 2,
      ).state;
      // One of them changing their mind is still weighed.
      const changed = PullsOps.submitReview(
        access,
        acting(900_000, "write"),
        n,
        { event: "REQUEST_CHANGES", body: "Wait." },
        T0 + 3,
      ).state;
      return { refused: [refused.status, refused.message], comment, changed };
    });
    expect(out.refused).toEqual([
      422,
      "at most 1000 people approve or request changes on one pull request; comment instead",
    ]);
    expect(out.comment).toBe("COMMENTED");
    expect(out.changed).toBe("CHANGES_REQUESTED");
  });

  it("gives each review the revision of the head it was given at, and the synchronize its own", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const move = (head: string, forced: boolean, now: number): void =>
        PullsOps.moveHead(
          access,
          agent,
          {
            number: n,
            head,
            base: A,
            forced,
            pastPaths: false,
            keepApprovals: false,
            act: agent.act,
          },
          now,
        );
      move(C, false, T0 + 1);
      move(D, true, T0 + 2);
      const at = (commitOid: string, now: number): number | null =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { event: "COMMENT", body: "Seen.", commitOid },
          now,
        ).revision;
      return {
        current: at(D, T0 + 3),
        first: at(B, T0 + 4),
        second: at(C, T0 + 5),
        listed: PullsSql.selectReviews(
          access.context.sql,
          1001,
          n,
          0,
          10,
        ).items.map((r) => r.revision),
        timeline: access.context.sql
          .exec<{ event: string }>(
            "SELECT event, json_extract(data, '$.before') AS before, json_extract(data, '$.after') AS after " +
              "FROM issue_events WHERE number = ? AND event LIKE 'head_ref%' ORDER BY event_id",
            n,
          )
          .toArray(),
        feed: access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.synchronized' ORDER BY rowid",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      };
    });
    // "revision N" on a review names the head it saw, read back the same way it was written.
    expect(out.current).toBe(3);
    expect(out.first).toBe(1);
    expect(out.second).toBe(2);
    expect(out.listed).toEqual([3, 1, 2]);
    // The timeline says each push, and which was forced.
    expect(out.timeline).toEqual([
      { event: "head_ref_pushed", before: B, after: C },
      { event: "head_ref_force_pushed", before: C, after: D },
    ]);
    // The feed's synchronize names the revision each push made, forced or not.
    expect(out.feed).toEqual([
      { before: B, after: C, revision: 2 },
      { event: "head_ref_force_pushed", before: C, after: D, revision: 3 },
    ]);
  });

  it("says whether the agent that opened a pull request has read each review that wakes it, and whoever else a review names (githost#1028)", async () => {
    const MAKER = AGENT_IDS + 7;
    const maker = acting(MAKER, "write", OWNER);
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = PullsOps.openPull(
        access,
        maker,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      const first = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "REQUEST_CHANGES", body: "Splice it." },
        T0 + 1,
      ).reviewId;
      const second = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@someone, look",
          mentions: [AGENT_IDS + 9, OWNER],
        },
        T0 + 2,
      ).reviewId;
      // The agent's own words tell it nothing.
      const own = PullsOps.submitReview(
        access,
        maker,
        n,
        { event: "COMMENT", body: "Spliced." },
        T0 + 3,
      ).reviewId;
      const seq = sql
        .exec<{ readonly seq: number }>(
          "SELECT seq FROM repo_events WHERE type = 'pulls.review_submitted' AND subject_id = ?",
          String(first),
        )
        .one().seq;
      IssuesSql.insertMentionsHeard(sql, [
        { seq, accountId: MAKER, at: T0 + 9, session: "s-1" },
      ]);
      const page = PullsOps.readPullPage(access, owner, n, {});
      const heard = (id: number) =>
        page.reviews.find((r) => r.reviewId === id)?.mentioned;
      return { first: heard(first), second: heard(second), own: heard(own) };
    });
    expect(out.first).toEqual([
      { accountId: MAKER, heard: { at: T0 + 9, session: "s-1" } },
    ]);
    expect(out.second).toEqual([
      { accountId: MAKER, heard: null },
      { accountId: AGENT_IDS + 9, heard: null },
    ]);
    expect(out.own).toBeUndefined();
  });

  it("takes a verdict on the maker's pull request from its agents, each as theirs, keeping whom each counts as, and refuses only the maker's own", async () => {
    const LEAD = 2 ** 40 + 1;
    const lead = { accountId: LEAD, login: "ines/lead" };
    const worker = (id: number, roleFrom: typeof lead | null): Issues.Acting =>
      withAct(acting(id, "write", OWNER), { chain: [LEAD, OWNER], roleFrom });
    const out = await withCollab((access) => {
      const n = PullsOps.openPull(
        access,
        acting(LEAD, "write", OWNER),
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      const approve = (by: Issues.Acting) =>
        PullsOps.submitReview(access, by, n, { event: "APPROVE" }, T0 + 1);
      const allowed = (by: Issues.Acting) =>
        PullsOps.readPullPage(access, by, n, {}).viewer.pull.approve.allowed;
      const unassigned = worker(LEAD + 1, lead);
      const reviewer = worker(LEAD + 2, null);
      const maker = acting(LEAD, "write", OWNER);
      return {
        allowed: [allowed(unassigned), allowed(reviewer), allowed(maker)],
        refused: thrown(() => approve(maker)),
        states: [approve(unassigned).state, approve(reviewer).state],
        kept: PullsSql.selectVerdicts(access.context.sql, n).map((v) => [
          v.authorId,
          v.countsAs,
        ]),
      };
    });
    expect(out.allowed).toEqual([true, true, false]);
    expect(out.refused.status).toBe(422);
    expect(out.refused.message).toBe(
      "you can't approve or request changes on your own pull request",
    );
    expect(out.states).toEqual(["APPROVED", "APPROVED"]);
    // The merge gate decides what counts: the unassigned one's approval counts as ines/lead's.
    expect(out.kept).toEqual([
      [LEAD + 1, lead],
      [LEAD + 2, null],
    ]);
  });

  it("decides on approval, waits on a merger, and dismisses the approval when the head moves", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const ownApproval = thrown(() =>
        PullsOps.submitReview(access, agent, n, { event: "APPROVE" }, T0 + 1),
      ).status;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 2,
      );
      const approved = PullsSql.select(access.context.sql, 1001, n);
      const verdictsBefore = PullsSql.selectLatestVerdicts(
        access.context.sql,
        n,
        31,
      );
      PullsOps.moveHead(
        access,
        agent,
        {
          number: n,
          head: C,
          base: A,
          forced: false,
          pastPaths: false,
          keepApprovals: false,
          act: agent.act,
        },
        T0 + 3,
      );
      const moved = PullsSql.select(access.context.sql, 1001, n);
      const dismissed = PullsSql.selectReviewRow(
        access.context.sql,
        n,
        review.reviewId,
      )?.state;
      const verdictsAfter = PullsSql.selectLatestVerdicts(
        access.context.sql,
        n,
        31,
      );
      return {
        ownApproval,
        approved,
        moved,
        dismissed,
        verdictsBefore,
        verdictsAfter,
        revisionAfter: PullsSql.selectRevision(access.context.sql, n),
      };
    });
    // What the Tenant's review list carries: each reviewer's latest, at the revision it was given;
    // the head's move makes the pull's revision 2, so the dismissal is plainly not current.
    expect(out.verdictsBefore).toEqual([
      { authorId: OWNER, state: "APPROVED", revision: 1 },
    ]);
    expect(out.verdictsAfter).toEqual([
      { authorId: OWNER, state: "DISMISSED", revision: 1 },
    ]);
    expect(out.revisionAfter).toBe(2);
    expect(out.ownApproval).toBe(422);
    expect(out.approved?.reviewState).toBe("approved");
    expect(out.approved?.waitingOn).toEqual({
      kind: "merger",
      accounts: [OWNER],
    });
    expect(out.moved?.head.oid).toBe(C);
    expect(out.moved?.reviewState).toBe("none");
    expect(out.dismissed).toBe("DISMISSED");
  });

  it("takes turns: a change request waits on the author, the author's reply hands it back", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "REQUEST_CHANGES", body: "Add a test." },
        T0 + 1,
      );
      const waiting = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "Done in words.", mentions: [] },
        T0 + 2,
      );
      PullsOps.refreshWaiting(access, n);
      return {
        waiting,
        answered: PullsSql.select(access.context.sql, 1001, n)?.waitingOn,
      };
    });
    expect(out.waiting).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.answered).toEqual({ kind: "reviewers", accounts: [OWNER] });
  });

  it("tells a person what they have to do next on their own pull request, and an agent nothing more (githost#388)", async () => {
    const told = async (byAgent: boolean): Promise<unknown> =>
      withCollab((access) => {
        const { sql } = access.context;
        const n = open(access).number;
        sql.exec(
          "UPDATE issues SET author_id = ?, author_relation = 'collaborator' WHERE number = ?",
          byAgent ? AGENT_IDS + 8 : PERSON,
          n,
        );
        const sent = (act: () => void): unknown[] => {
          const from = ReplicationOps.pending(access.context).length;
          act();
          return ReplicationOps.pending(access.context)
            .slice(from)
            .flatMap((r) => {
              const sends: unknown = JSON.parse(r.event);
              return [sends].flat().flatMap((e) => {
                const at = (v: unknown, k: string): unknown =>
                  Reflect.get(Object(v), k);
                const d = at(at(e, "item") ?? e, "delivery");
                const yours = at(at(at(d, "state"), "now"), "yours");
                return yours === undefined
                  ? []
                  : [
                      [
                        at(r, "dest"),
                        yours,
                        at(d, "quiet"),
                        at(at(d, "actor"), "accountId"),
                      ],
                    ];
              });
            });
        };
        const review =
          (event: "REQUEST_CHANGES" | "APPROVE", at: number) => () => {
            PullsOps.submitReview(
              access,
              owner,
              n,
              { event, body: "Add a test." },
              at,
            );
          };
        return {
          asked: sent(review("REQUEST_CHANGES", T0 + 1)),
          approved: sent(review("APPROVE", T0 + 2)),
          again: sent(() => PullsOps.refreshWaiting(access, n)),
        };
      });
    // Said with whose review made it theirs.
    const to = (move: string) => [
      ["inbox:" + String(PERSON), move, true, OWNER],
    ];
    expect(await told(false)).toEqual({
      asked: to("changes"),
      approved: to("approved"),
      again: [],
    });
    expect(await told(true)).toEqual({ asked: [], approved: [], again: [] });
  });

  it("tells an agent once that its change conflicts, once somebody is asked for a review or approves it, and a person nothing (githost#1197)", async () => {
    const told = async (
      byAgent: boolean,
      by: "approval" | "request",
    ): Promise<unknown> =>
      withCollab((access) => {
        const { sql } = access.context;
        const n = open(access).number;
        sql.exec(
          "UPDATE issues SET author_id = ?, author_relation = 'collaborator' WHERE number = ?",
          byAgent ? AGENT_IDS + 8 : PERSON,
          n,
        );
        const sent = (act: () => void): unknown[] => {
          const from = ReplicationOps.pending(access.context).length;
          act();
          return ReplicationOps.pending(access.context)
            .slice(from)
            .flatMap((r) => {
              const sends: unknown = JSON.parse(r.event);
              return [sends].flat().flatMap((e) => {
                const at = (v: unknown, k: string): unknown =>
                  Reflect.get(Object(v), k);
                const d = at(at(e, "item") ?? e, "delivery");
                const base = at(at(at(d, "state"), "now"), "conflict");
                return base === undefined
                  ? []
                  : [[at(r, "dest"), base, at(d, "reason"), at(d, "quiet")]];
              });
            });
        };
        const facts = (mergeable: Pulls.Mergeable) => () => {
          PullsOps.recordFacts(
            access,
            n,
            {
              head: PullsSql.selectRow(sql, n)?.headOid ?? "",
              mergeable,
              rebaseable: null,
              commits: 1,
              additions: 1,
              deletions: 0,
              changedFiles: 1,
            },
            T0 + 1,
          );
        };
        const ask = () => {
          PullsOps.requestReviewers(
            access,
            agent,
            { number: n, accounts: [OWNER], teams: [], mode: "add" },
            T0 + 2,
          );
        };
        const approve = (at: number) => () => {
          PullsOps.submitReview(
            access,
            owner,
            n,
            { event: "APPROVE", body: "" },
            at,
          );
        };
        return {
          atWork: sent(facts("conflicting")),
          handedOver: sent(by === "request" ? ask : approve(T0 + 2)),
          // More merges leave it as it was, and just after each nobody knows.
          again: sent(() => {
            facts("unknown")();
            facts("conflicting")();
          }),
          mended: sent(facts("clean")),
          merged: sent(facts("conflicting")),
        };
      });
    const to = "inbox:" + String(AGENT_IDS + 8);
    const news = [[to, "main", "merge_conflict", false]];
    for (const by of ["approval", "request"] as const)
      expect(await told(true, by), by).toEqual({
        atWork: [],
        handedOver: news,
        again: [],
        mended: [[to, "", null, true]],
        merged: news,
      });
    expect(await told(false, "approval")).toEqual({
      atWork: [],
      handedOver: [],
      again: [],
      mended: [],
      merged: [],
    });
  });

  it("tells whoever is asked for a review whose move it is, and takes asking again as the author's answer", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access, "feature", true).number;
      /** What the Inboxes are sent of whose move it is since `from`: the account and the facet. */
      const turns = (from: number): unknown[] =>
        ReplicationOps.pending(access.context)
          .slice(from)
          .flatMap((r) => {
            const sends: unknown = JSON.parse(r.event);
            return [sends].flat().flatMap((e) => {
              const at = (v: unknown, k: string): unknown =>
                Reflect.get(Object(v), k);
              const item = at(e, "item") ?? e;
              const d = at(item, "delivery");
              const turn = at(at(at(d, "state"), "now"), "turn");
              return turn === undefined
                ? []
                : [[at(r, "dest"), turn, at(d, "quiet")]];
            });
          });
      const step = (act: () => void) => {
        const from = ReplicationOps.pending(access.context).length;
        act();
        return {
          waits: PullsSql.select(sql, 1001, n)?.waitingOn.kind,
          told: turns(from),
        };
      };
      const ask = (id: number, at: number) => () => {
        PullsOps.requestReviewers(
          access,
          agent,
          { number: n, accounts: [id], teams: [], mode: "add" },
          at,
        );
      };
      return {
        askedInDraft: step(ask(OWNER, T0 + 1)),
        readied: step(() => {
          PullsOps.editPull(
            access,
            agent,
            { number: n, patch: { draft: false }, mentions: [] },
            T0 + 2,
          );
        }),
        askedOnTheirMove: step(ask(PERSON, T0 + 3)),
        reviewed: step(() => {
          PullsOps.submitReview(
            access,
            owner,
            n,
            { event: "REQUEST_CHANGES", body: "Add a test." },
            T0 + 4,
          );
        }),
        // In the review's own millisecond, with no words.
        askedAgain: step(ask(OWNER, T0 + 4)),
        handedOn: step(() => {
          PullsOps.submitReview(
            access,
            owner,
            n,
            { event: "COMMENT", body: "Why?" },
            T0 + 6,
          );
          PullsOps.swapReviewer(access, owner, n, PERSON, OWNER, T0 + 7);
        }),
      };
    });
    const told = (id: number, turn: string) => [
      "inbox:" + String(id),
      turn,
      true,
    ];
    expect(out.askedInDraft).toEqual({
      waits: "author",
      told: [told(OWNER, "0")],
    });
    expect(out.readied).toEqual({
      waits: "reviewers",
      told: [told(OWNER, "1")],
    });
    expect(out.askedOnTheirMove).toEqual({ waits: "reviewers", told: [] });
    // Whoever reviewed without approving hears too: the author's answer is theirs to look at.
    expect(out.reviewed).toEqual({
      waits: "author",
      told: [told(PERSON, "0"), told(OWNER, "0")],
    });
    expect(out.askedAgain.waits).toBe("reviewers");
    expect(out.askedAgain.told).toEqual(
      expect.arrayContaining([told(OWNER, "1"), told(PERSON, "1")]),
    );
    // Handing a request on isn't the author's answer.
    expect(out.handedOn.waits).toBe("author");
    expect(out.handedOn.told.at(-1)).toEqual(told(OWNER, "0"));
  });

  it("hands the author's answer back to whoever reviewed, short of an approval", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const review = (
        who: Issues.Acting,
        event: "REQUEST_CHANGES" | "COMMENT" | "APPROVE",
        at: number,
      ) => {
        PullsOps.submitReview(access, who, n, { event, body: "Hm." }, at);
        return PullsSql.selectAnswerable(sql, n, AGENT);
      };
      return [
        review(owner, "REQUEST_CHANGES", T0 + 1),
        review(acting(OTHER, "write"), "COMMENT", T0 + 2),
        // The author's own review of their pull request isn't one to answer.
        review(agent, "COMMENT", T0 + 3),
        review(acting(OTHER, "write"), "APPROVE", T0 + 4),
        // Words after an approval leave it standing.
        review(acting(OTHER, "write"), "COMMENT", T0 + 5),
      ].map((ids) => ids.toSorted((a, b) => a - b));
    });
    const both = [OWNER, OTHER].toSorted((a, b) => a - b);
    expect(out).toEqual([[OWNER], both, both, [OWNER], [OWNER]]);
  });

  it("lists reviews of the states asked for alone, from either end and past a cursor", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const ids = (["COMMENT", "APPROVE", "COMMENT", "APPROVE"] as const).map(
        (event, i) =>
          PullsOps.submitReview(
            access,
            owner,
            n,
            { event, body: "Hm." },
            T0 + 1 + i,
          ).reviewId,
      );
      const listed = (
        after: number,
        order: Pulls.PageOrder,
        states: readonly Pulls.SubmittedState[] | undefined,
      ) => {
        const page = PullsSql.selectReviews(
          access.context.sql,
          1001,
          n,
          after,
          1,
          order,
          0,
          states,
        );
        return [
          page.items.map((r) => ids.indexOf(r.reviewId)),
          page.next !== null,
        ];
      };
      return [
        listed(0, "asc", ["APPROVED"]),
        listed(ids[1] ?? 0, "asc", ["APPROVED"]),
        listed(0, "desc", ["COMMENTED"]),
        listed(0, "asc", ["DISMISSED"]),
        listed(0, "desc", ["DISMISSED", "APPROVED"]),
        listed(0, "asc", undefined),
      ];
    });
    expect(out).toEqual([
      [[1], true],
      [[3], false],
      [[2], true],
      [[], false],
      [[3], true],
      [[0], true],
    ]);
  });

  it("an approval that doesn't count hands the author nothing to address, and its giver nothing more to review until the next push (githost#388)", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const waits = (n: number) => {
        PullsOps.refreshWaiting(access, n);
        return PullsSql.select(sql, 1001, n)?.waitingOn;
      };
      const says = (n: number, event: "APPROVE" | "COMMENT", at: number) => {
        PullsOps.submitReview(access, reader, n, { event, body: "Hm" }, at);
        return waits(n);
      };
      const reply = (n: number, at: number) => {
        IssuesOps.commentOn(
          access,
          agent,
          { number: n, body: "Done.", mentions: [] },
          PullsOps.turnAt(access, n, at),
        );
        return waits(n);
      };
      const n = open(access).number;
      return {
        approved: says(n, "APPROVE", T0 + 5),
        thanked: reply(n, T0 + 6),
        commented: says(n, "COMMENT", T0 + 7),
        answered: reply(n, T0 + 8),
        approvedAgain: says(n, "APPROVE", T0 + 9),
        // An approval that counts is wanted here, so this one leaves it with whoever can give it.
        ruled: (() => {
          Rules.put(
            sql,
            "refs/heads/main",
            {
              exclude: [],
              checksOnCreate: false,
              name: null,
              reviews: {
                count: 1,
                dismissStale: false,
                lastPush: false,
                codeOwners: false,
              },
              checks: null,
              enforceAdmins: false,
              linearHistory: false,
              forcePushes: false,
              deletions: false,
              blockCreations: false,
              lock: false,
              conversationResolution: false,
              bypass: [],
              bypassTeams: [],
              mergeQueue: null,
              off: null,
            },
            OWNER,
            T0,
          );
          return waits(n);
        })(),
        // Asking only that somebody other than the last pusher approves asks for one too.
        byAnother: (() => {
          Rules.put(
            sql,
            "refs/heads/main",
            {
              exclude: [],
              checksOnCreate: false,
              name: null,
              reviews: {
                count: 0,
                dismissStale: false,
                lastPush: true,
                codeOwners: false,
              },
              checks: null,
              enforceAdmins: false,
              linearHistory: false,
              forcePushes: false,
              deletions: false,
              blockCreations: false,
              lock: false,
              conversationResolution: false,
              bypass: [],
              bypassTeams: [],
              mergeQueue: null,
              off: null,
            },
            OWNER,
            T0,
          );
          return waits(n);
        })(),
      };
    });
    const merging = { kind: "merger", accounts: [] };
    expect(out).toEqual({
      approved: merging,
      thanked: merging,
      commented: { kind: "author", accounts: [AGENT] },
      answered: { kind: "reviewers", accounts: [OTHER] },
      approvedAgain: merging,
      ruled: { kind: "reviewers", accounts: [] },
      byAnother: { kind: "reviewers", accounts: [] },
    });
  });

  it("whoever reviewed and then asked somebody else owes no review of their own, until the author answers them (githost#388)", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const waits = () =>
        PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const asks = (accounts: number[], teams: number[], at: number) => {
        PullsOps.requestReviewers(
          access,
          owner,
          { number: n, accounts, teams, mode: "add" },
          at,
        );
        return waits();
      };
      const says = (by: Issues.Acting, at: number) => {
        PullsOps.submitReview(
          access,
          by,
          n,
          { event: "COMMENT", body: "Is that meant?" },
          at,
        );
        return waits();
      };
      const replies = (at: number) => {
        IssuesOps.commentOn(
          access,
          agent,
          { number: n, body: "Yes.", mentions: [] },
          PullsOps.turnAt(access, n, at),
        );
        PullsOps.refreshWaiting(access, n);
        return waits();
      };
      return {
        commented: says(owner, T0 + 5),
        asked: asks([OTHER], [], T0 + 6),
        // The author answers what they asked, though somebody else's review is awaited too.
        first: replies(T0 + 7),
        // Said again since: it's the author's to answer, and theirs to look at after that.
        again: says(owner, T0 + 8),
        answered: replies(T0 + 9),
        // A team is somebody too, though it's no account.
        team: asks([], [7], T0 + 10),
      };
    });
    const author = { kind: "author", accounts: [AGENT] };
    const both = {
      kind: "reviewers",
      accounts: [OWNER, OTHER].sort((a, b) => a - b),
    };
    expect(out).toEqual({
      commented: author,
      asked: { kind: "reviewers", accounts: [OTHER] },
      first: both,
      again: author,
      answered: both,
      team: { kind: "reviewers", accounts: [OTHER] },
    });
  });

  it("a finished review asks the agent that opened it to look now, from a writer or whomever was asked (githost#1028)", async () => {
    // An owned agent, by its id: a person who opened it is told as before.
    const bot = acting(AGENT_IDS + 7, "write", OWNER);
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access, "feature", false, bot).number;
      let at = T0;
      /** Whom the review asks to look now, and what its event carries for notify. */
      const reviews = (
        by: Issues.Acting,
        event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
        body = "",
      ) => {
        PullsOps.submitReview(access, by, n, { event, body }, (at += 1));
        const e = sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.review_submitted' ORDER BY seq DESC LIMIT 1",
          )
          .one();
        return (JSON.parse(e.payload) as { answers?: unknown }).answers;
      };
      const reader = acting(OTHER, "read");
      const changes = reviews(owner, "REQUEST_CHANGES", "Add a test.");
      const comments = reviews(owner, "COMMENT", "Is that meant?");
      const approved = reviews(owner, "APPROVE");
      const stranger = reviews(reader, "COMMENT", "Nice.");
      PullsOps.requestReviewers(
        access,
        owner,
        { number: n, accounts: [OTHER], teams: [], mode: "add" },
        (at += 1),
      );
      // Asked, they answer it once; what they say after that is a reader's again.
      const asked = reviews(reader, "COMMENT", "Fine by me.");
      const after = reviews(reader, "COMMENT", "One more thing.");
      // Its own remarks on its own pull request answer nobody.
      const own = reviews(bot, "COMMENT", "Rebased.");
      sql.exec(
        "INSERT INTO auto_merge (number, method, enabled_by_id, act, enabled_at) SELECT ?, 'merge', ?, MAX(id), 1 FROM acts",
        n,
        OWNER,
      );
      return {
        changes,
        comments,
        approved,
        stranger,
        asked,
        after,
        own,
        // It merges by itself: a bare approval leaves the agent nothing to do, and one with words is still read.
        merges: reviews(owner, "APPROVE"),
        withWords: reviews(owner, "APPROVE", "Tell the team once it's in."),
      };
    });
    expect(out).toEqual({
      changes: [AGENT_IDS + 7],
      comments: [AGENT_IDS + 7],
      approved: [AGENT_IDS + 7],
      stranger: undefined,
      asked: [AGENT_IDS + 7],
      after: undefined,
      own: undefined,
      merges: undefined,
      withWords: [AGENT_IDS + 7],
    });
  });

  it("a comment by an agent's own person on its pull request or issue asks the agent to look now, and keeps whether it has (githost#1062, #1074)", async () => {
    const BOT = AGENT_IDS + 7;
    const bot = acting(BOT, "write", OWNER);
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access, "feature", false, bot).number;
      let at = T0;
      const answers = () =>
        (
          JSON.parse(
            sql
              .exec<{ payload: string }>(
                "SELECT payload FROM repo_events WHERE type IN ('issues.comment_created', 'pulls.review_comment_created') " +
                  "ORDER BY seq DESC LIMIT 1",
              )
              .one().payload,
          ) as { answers?: unknown }
        ).answers;
      const says = (by: Issues.Acting, mentions: readonly number[] = []) => {
        const { commentId } = IssuesOps.commentOn(
          access,
          by,
          { number: n, body: "How do I try it?", mentions },
          (at += 1),
        );
        return { commentId, answers: answers() };
      };
      const person = says(owner);
      const heard = IssuesSql.selectMentionsHeard(sql, "issue-comment", [
        person.commentId,
      ]).get(person.commentId);
      PullsOps.commentOnLine(
        access,
        owner,
        n,
        { body: "Why?", path: "a.ts", line: 1, side: "RIGHT" },
        (at += 1),
      );
      const line = answers();
      const mine = IssuesOps.openIssue(
        access,
        bot,
        { create: { title: "Tides" }, mentions: [] },
        (at += 1),
      ).number;
      const onIssue = (by: Issues.Acting, assignees: readonly number[]) => {
        IssuesOps.editIssue(
          access,
          owner,
          {
            number: mine,
            patch: { assignees: [...assignees] },
            mentions: [],
          },
          (at += 1),
        );
        IssuesOps.commentOn(
          access,
          by,
          { number: mine, body: "Noted.", mentions: [] },
          (at += 1),
        );
        return answers();
      };
      return {
        person: person.answers,
        heard,
        line,
        issue: onIssue(owner, []),
        issueColleague: onIssue(acting(OTHER, "write"), []),
        // Handed to somebody, its comments are for them. The person who took it themselves is still answering.
        issueOthers: onIssue(owner, [OTHER]),
        issueTheirs: onIssue(owner, [OWNER]),
        issueShared: onIssue(owner, [BOT, OTHER]),
        another: says(owner, [OTHER]).answers,
        // Their own agent, in a repository where they only read: named or not.
        reads: says({ ...owner, role: "read" }).answers,
        readsNaming: says({ ...owner, role: "read" }, [BOT]).answers,
        colleague: says(acting(OTHER, "write")).answers,
        // An organization's agent, in its repository.
        member: says({ ...acting(OTHER, "write"), ofOrg: OWNER }).answers,
        visitor: says({ ...acting(OTHER, "read"), ofOrg: OWNER }).answers,
        agent: says(acting(AGENT_IDS + 8, "write", OWNER)).answers,
        own: says(bot).answers,
      };
    });
    expect(out).toEqual({
      person: [BOT],
      line: [BOT],
      heard: [{ accountId: BOT, heard: null }],
      issue: [BOT],
      issueColleague: undefined,
      issueOthers: undefined,
      issueTheirs: [BOT],
      issueShared: [BOT],
      another: undefined,
      reads: [BOT],
      readsNaming: [BOT],
      colleague: undefined,
      member: [BOT],
      visitor: undefined,
      agent: undefined,
      own: undefined,
    });
  });

  it("a comment that names nobody asks an assigned agent to look now only when it's from whoever gave it the work (githost#1106)", async () => {
    const MINE = AGENT_IDS + 7;
    const LEAD = AGENT_IDS + 8;
    const THEIRS = AGENT_IDS + 9;
    // Has done nothing here yet, so the repository doesn't know whose it is.
    const NEW = AGENT_IDS + 10;
    const mine = acting(MINE, "write", OWNER);
    const lead = acting(LEAD, "write", OWNER);
    const member = acting(OTHER, "write");
    const out = await withCollab((access) => {
      const { sql } = access.context;
      let at = T0;
      const rowOf = (number: number): IssuesSql.IssueRow => {
        const row = IssuesSql.selectRow(sql, number);
        if (row === undefined) throw new Error("no such issue");
        return row;
      };
      /** An issue or pull request `by` opened, each of `given` assigned by whom it says. */
      const item = (
        by: Issues.Acting,
        given: readonly (readonly [Issues.Acting | null, number])[],
        pull = false,
      ): number => {
        const { number } = pull
          ? open(access, `b${String((at += 1))}`, false, by)
          : IssuesOps.openIssue(
              access,
              by,
              { create: { title: "Seats" }, mentions: [] },
              (at += 1),
            );
        const row = rowOf(number);
        const have: number[] = [];
        for (const [who, to] of given) {
          have.push(to);
          IssuesOps.setAssignees(access, who, row, have, (at += 1));
        }
        return number;
      };
      /** Whom `by`'s comment there asks to look now, and that the page says the same beforehand. */
      const says = (
        n: number,
        by: Issues.Acting,
        mentions: readonly number[] = [],
      ): readonly number[] => {
        const before = IssuesOps.hearsBefore(sql, by, rowOf(n));
        const { commentId, waits = [] } = IssuesOps.commentOn(
          access,
          by,
          { number: n, body: "Not more than 3.", mentions },
          (at += 1),
        );
        const heard = IssuesSql.selectMentionsHeard(sql, "issue-comment", [
          commentId,
        ]);
        const told = (heard.get(commentId) ?? []).map((h) => h.accountId);
        const all = new Set([
          ...(mentions.length === 0 ? before.now : []),
          ...before.asked,
        ]);
        if (mentions.length === 0 || before.asked.length > 0)
          expect(told.toSorted((a, b) => a - b)).toEqual(
            [...all, ...mentions.filter((m) => m >= AGENT_IDS)].toSorted(
              (a, b) => a - b,
            ),
          );
        // Whom the page says waits is whom the comment then says it left waiting.
        if (mentions.length === 0) expect(waits).toEqual(before.waits);
        return told.toSorted((a, b) => a - b);
      };
      const program = item(owner, [[owner, MINE]]);
      const byLead = item(owner, [[lead, NEW]]);
      const taken = item(owner, [[mine, MINE]]);
      const two = item(owner, [
        [owner, MINE],
        [owner, THEIRS],
      ]);
      const split = item(owner, [
        [owner, MINE],
        [member, THEIRS],
      ]);
      const shared = item(owner, [
        [owner, MINE],
        [owner, OWNER],
      ]);
      const triager = acting(PERSON, "triage");
      const byTriage = item(owner, [[triager, MINE]]);
      const byTemplate = item(owner, [[null, NEW]]);
      const byColleague = item(owner, [[member, MINE]]);
      const byColleagueNew = item(owner, [[member, NEW]]);
      const opened = item(mine, [[member, MINE]]);
      const pull = item(owner, [[owner, MINE]], true);
      // It unsubscribed, so what isn't for it never reaches it: nobody may be told that it waits.
      const left = item(owner, [
        [owner, MINE],
        [member, THEIRS],
      ]);
      IssuesSql.watchIssue(sql, left, MINE, false, (at += 1));
      // Its agent asked a colleague, who didn't give it the work, and can't go on until they answer.
      const asking = item(owner, [
        [owner, MINE],
        [owner, THEIRS],
      ]);
      IssuesOps.commentOn(
        access,
        mine,
        { number: asking, body: "Which?", mentions: [OTHER], asks: true },
        (at += 1),
      );
      const waits = (by: Issues.Acting, mentions: readonly number[] = []) =>
        IssuesOps.commentOn(
          access,
          by,
          { number: left, body: "Noted.", mentions },
          (at += 1),
        ).waits;
      return {
        unsubscribed: waits(lead),
        unsubscribedGiver: waits(owner),
        unsubscribedNamingAPerson: waits(owner, [OTHER]),
        unsubscribedPage: IssuesOps.hearUnnamed(sql, lead, rowOf(left)).waits,
        unsubscribedStillHears: says(left, owner),
        askedPage: IssuesOps.hearsBefore(sql, member, rowOf(asking)),
        asked: says(asking, member),
        askedNamingAPerson: says(asking, member, [OWNER]),
        giver: says(program, owner),
        colleague: says(program, member),
        stranger: says(program, reader),
        itself: says(program, mine),
        anotherAgent: says(program, lead),
        namingAnother: says(program, owner, [THEIRS]),
        namingAPerson: says(program, owner, [OTHER]),
        lead: says(byLead, lead),
        leadsPerson: says(byLead, owner),
        // An organization's own, in its repository: anyone who can write.
        leadsMember: says(byLead, { ...member, ofOrg: OWNER }),
        leadsVisitor: says(byLead, { ...reader, ofOrg: OWNER }),
        leadsPersonReads: says(byLead, { ...owner, role: "read" }),
        takenItself: says(taken, owner),
        takenItselfReads: says(taken, { ...owner, role: "read" }),
        takenItselfColleague: says(taken, member),
        several: says(two, owner),
        severalSplit: says(split, owner),
        severalSplitOther: says(split, member),
        besideTheWriter: says(shared, owner),
        triage: says(byTriage, triager),
        triageNowWrites: says(byTriage, acting(PERSON, "write")),
        giverNowReads: says(split, { ...member, role: "read" }),
        template: says(byTemplate, member),
        templateReader: says(byTemplate, reader),
        templateAgent: says(byTemplate, lead),
        // Somebody else assigned it: its own person is heard all the same, once it has done anything here.
        ownPerson: says(byColleague, owner),
        ownPersonNew: says(byColleagueNew, owner),
        openedAndAssigned: says(opened, owner),
        pull: says(pull, owner),
        pullColleague: says(pull, member),
      };
    });
    expect(out).toEqual({
      unsubscribed: [THEIRS],
      unsubscribedGiver: [THEIRS],
      unsubscribedNamingAPerson: [THEIRS],
      unsubscribedPage: [THEIRS],
      unsubscribedStillHears: [MINE],
      askedPage: { now: [], waits: [THEIRS], asked: [MINE] },
      asked: [MINE],
      askedNamingAPerson: [MINE],
      giver: [MINE],
      colleague: [],
      stranger: [],
      itself: [],
      anotherAgent: [],
      namingAnother: [THEIRS],
      namingAPerson: [],
      lead: [NEW],
      leadsPerson: [NEW],
      leadsMember: [NEW],
      leadsVisitor: [],
      leadsPersonReads: [],
      takenItself: [MINE],
      takenItselfReads: [MINE],
      takenItselfColleague: [],
      several: [MINE, THEIRS],
      severalSplit: [MINE],
      severalSplitOther: [THEIRS],
      besideTheWriter: [MINE],
      triage: [],
      triageNowWrites: [MINE],
      giverNowReads: [],
      template: [NEW],
      templateReader: [],
      templateAgent: [],
      ownPerson: [MINE],
      ownPersonNew: [],
      openedAndAssigned: [MINE],
      pull: [MINE],
      pullColleague: [],
    });
  });

  it("a comment that names nobody asks the agent whose goal the issue is to look now, when it's from whoever gave it that (githost#1131)", async () => {
    const MINE = AGENT_IDS + 7;
    const LEAD = AGENT_IDS + 8;
    const THEIRS = AGENT_IDS + 9;
    const mine = acting(MINE, "write", OWNER);
    const lead = acting(LEAD, "write", OWNER);
    const member = acting(OTHER, "write");
    const out = await withCollab((access) => {
      const { sql } = access.context;
      let at = T0;
      const issue = (): number =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title: "Tides" }, mentions: [] },
          (at += 1),
        ).number;
      const goal = (
        agentId: number,
        on: number | null,
        setBy: number,
        setByPerson: number | null = null,
        ownerId = OWNER,
        told = (at += 1),
      ): void =>
        GoalsSql.put(sql, agentId, {
          ownerId,
          chain: [],
          goal: on === null ? null : { number: on, setBy, setByPerson },
          at: told,
        });
      const pageSays = (n: number, by: Issues.Acting) => {
        const row = IssuesSql.selectRow(sql, n);
        if (row === undefined) throw new Error("no such issue");
        return IssuesOps.hearsBefore(sql, by, row);
      };
      /** Whom `by`'s comment asks to look now, and that the page says the same beforehand. */
      const says = (
        n: number,
        by: Issues.Acting,
        mentions: readonly number[] = [],
      ): readonly number[] => {
        const before = pageSays(n, by);
        const { commentId, waits = [] } = IssuesOps.commentOn(
          access,
          by,
          { number: n, body: "Not after six.", mentions },
          (at += 1),
        );
        const told = (
          IssuesSql.selectMentionsHeard(sql, "issue-comment", [commentId]).get(
            commentId,
          ) ?? []
        )
          .map((h) => h.accountId)
          .toSorted((a, b) => a - b);
        if (mentions.length === 0)
          expect(before.now.toSorted((a, b) => a - b)).toEqual(told);
        expect(waits).toEqual([]);
        return told;
      };
      const n = issue();
      const nobody = says(n, owner);
      // A lead of the owner's gave it its goal.
      goal(MINE, n, LEAD, OWNER);
      const given = {
        nobody,
        person: says(n, owner),
        lead: says(n, lead),
        itself: says(n, mine),
        colleague: says(n, member),
        // Nobody learns whose goal it is from the page.
        colleaguesPage: pageSays(n, member),
        namingAPerson: says(n, owner, [OTHER]),
        namingAnother: says(n, owner, [THEIRS]),
        leadReads: says(n, { ...lead, role: "read" }),
      };
      // Another owner's agent, set to work here by somebody who can write here, then only read.
      const away = issue();
      goal(THEIRS, away, OTHER, null, PERSON);
      const another = {
        setter: says(away, member),
        setterReads: says(away, { ...member, role: "read" }),
        itsPerson: says(away, acting(PERSON, "write")),
        owner: says(away, owner),
      };
      // The issue is somebody else's to do: the agent it was given to as its goal hears all the same.
      const row = IssuesSql.selectRow(sql, n);
      if (row === undefined) throw new Error("no such issue");
      IssuesOps.setAssignees(access, owner, row, [OTHER], (at += 1));
      const assigned = says(n, owner);
      // Three with one goal: each is told, and the page says so.
      goal(LEAD, n, OWNER);
      goal(THEIRS, n, OWNER);
      const three = says(n, owner);
      // Its goal is another issue now; a telling from before that comes late changes nothing.
      const next = issue();
      goal(MINE, next, OWNER);
      goal(MINE, n, OWNER, null, OWNER, T0);
      const replaced = says(n, owner);
      const moved = says(next, owner);
      goal(MINE, null, OWNER);
      // On a public repository anybody's agents may have the issue as their goal: they push nobody's out.
      const crowded = issue();
      goal(MINE, crowded, OWNER);
      for (let i = 0; i < 30; i += 1)
        goal(AGENT_IDS + 100 + i, crowded, PERSON, null, PERSON);
      const own = issue();
      for (let i = 0; i < 30; i += 1) goal(AGENT_IDS + 100 + i, own, OWNER);
      return {
        crowded: says(crowded, owner),
        // Its newest ten, where more are one person's.
        many: says(own, owner),
        given,
        another,
        assigned,
        three,
        replaced,
        moved,
        ended: says(next, owner),
      };
    });
    expect(out).toEqual({
      crowded: [MINE],
      many: Array.from({ length: 10 }, (_, i) => AGENT_IDS + 120 + i),
      given: {
        nobody: [],
        person: [MINE],
        lead: [MINE],
        itself: [],
        colleague: [],
        colleaguesPage: { now: [], waits: [], asked: [] },
        namingAPerson: [],
        namingAnother: [THEIRS],
        leadReads: [],
      },
      another: {
        setter: [THEIRS],
        setterReads: [],
        itsPerson: [THEIRS],
        owner: [],
      },
      assigned: [MINE],
      three: [MINE, LEAD, THEIRS],
      replaced: [LEAD, THEIRS],
      moved: [MINE],
      ended: [],
    });
  });

  it("tells an agent's Account who merged its pull request, or asked for changes in a review that wakes it, and nothing else (githost#1038)", async () => {
    const BOT = AGENT_IDS + 7;
    const bot = acting(BOT, "write", OWNER);
    const sent: Inbound.PullMessage[] = [];
    const out = await withCollab(async (access) => {
      const { context } = access;
      const told = () => toldOf(access).length;
      let at = T0;
      const review = (
        by: Issues.Acting,
        n: number,
        event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
      ) => {
        PullsOps.submitReview(access, by, n, { event, body: "Hm." }, (at += 1));
        return told();
      };
      const merge = (n: number, by: Issues.Acting) => {
        PullsOps.recordMerged(
          access,
          by,
          n,
          { at: (at += 1), by: by.actor, oid: B, method: "merge" },
          null,
        );
        return told();
      };
      const n = open(access, "feature", false, bot).number;
      const theirs = open(access, "other", false, owner).number;
      const own = open(access, "third", false, bot).number;
      const counts = [
        review(owner, n, "COMMENT"),
        review(owner, n, "APPROVE"),
        // Somebody who can't write and wasn't asked wakes nobody, so nobody is told.
        review(acting(OTHER, "read"), n, "REQUEST_CHANGES"),
        review(owner, n, "REQUEST_CHANGES"),
        merge(n, owner),
        // A person's pull request, and one the agent merged itself.
        review(acting(OTHER, "write"), theirs, "REQUEST_CHANGES"),
        merge(theirs, owner),
        merge(own, bot),
      ];
      for (const m of toldOf(access))
        await PullsActor.receive(
          {
            context: {
              ...context,
              ports: {
                ...context.ports,
                directory: {
                  ...context.ports.directory,
                  logins: async (ids) => new Map(ids.map((id) => [id, "mona"])),
                },
                told: {
                  send: async (message) => {
                    sent.push(message);
                  },
                },
              },
            },
          },
          m,
        );
      return { counts, n, name: context.entity.name };
    });
    expect(out.counts).toEqual([0, 0, 0, 1, 2, 2, 2, 2]);
    const act = {
      kind: "pull",
      agentId: BOT,
      by: OWNER,
      repoId: 1001,
      repo: "mona/" + out.name,
      number: out.n,
    };
    expect(sent).toEqual([
      { ...act, what: "changes", at: T0 + 4 },
      { ...act, what: "merged", at: T0 + 5 },
    ]);
    expect(sent.every(Inbound.isWakeQueueMessage)).toBe(true);
  });

  it("waits on whoever asked for changes, not on somebody else who only answered a question (githost#157)", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const other = acting(OTHER, "write");
      const waits = () =>
        PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const says = (by: Issues.Acting, at: number) => {
        IssuesOps.commentOn(
          access,
          by,
          { number: n, body: "Blue, please.", mentions: [] },
          PullsOps.turnAt(access, n, at),
        );
        PullsOps.refreshWaiting(access, n);
        return waits();
      };
      return {
        // Nobody has reviewed: a comment is what the author answers.
        commented: says(other, T0 + 1),
        answered: says(agent, T0 + 2),
        reviewed: (() => {
          PullsOps.submitReview(
            access,
            owner,
            n,
            { event: "REQUEST_CHANGES", body: "Add a test." },
            T0 + 3,
          );
          return waits();
        })(),
        asks: says(agent, T0 + 4),
        told: says(other, T0 + 5),
        done: says(agent, T0 + 6),
      };
    });
    const author = { kind: "author", accounts: [AGENT] };
    const reviewer = { kind: "reviewers", accounts: [OWNER] };
    expect(out).toEqual({
      commented: author,
      answered: { kind: "reviewers", accounts: [OTHER] },
      reviewed: author,
      asks: reviewer,
      told: author,
      done: reviewer,
    });
  });

  it("a mod's comment, or a remark of an agent nobody asked, takes no turn: whoever is to look still is (githost#1113)", async () => {
    const HOST = AGENT_IDS + 9_001;
    const host = acting(HOST, "read", OTHER);
    const mods = acting(MODS_ID, "read");
    const other = acting(OTHER, "write");
    /** Whose move it is after each of `by` comments in turn, where `asked` was asked to review. */
    const after = (asked: number | null, ...by: readonly Issues.Acting[]) =>
      withCollab((access) => {
        const n = open(access).number;
        if (asked !== null)
          PullsOps.requestReviewers(
            access,
            agent,
            { number: n, accounts: [asked], teams: [], mode: "add" },
            T0 + 1,
          );
        return by.map((who, i) => {
          IssuesOps.commentOn(
            access,
            who,
            { number: n, body: "Preview: https://x.test", mentions: [] },
            PullsOps.turnAt(access, n, T0 + 2 + i),
          );
          PullsOps.refreshWaiting(access, n);
          return PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
        });
      });
    const out = {
      // Its author's own next word doesn't hand it to either.
      nobody: await after(null, mods, host, agent),
      // A person's word is one for the author, asked or not.
      person: await after(OWNER, mods, host, other),
      // An agent that was asked answers in plain words, and that's for the author.
      agent: await after(HOST, host),
    };
    const author = { kind: "author", accounts: [AGENT] };
    const none = { kind: "reviewers", accounts: [] };
    const owners = { kind: "reviewers", accounts: [OWNER] };
    expect(out).toEqual({
      nobody: [none, none, none],
      person: [owners, owners, author],
      agent: [author],
    });
  });

  it("somebody's word to the agent asked for a review leaves it that agent's move, and one that names the author doesn't (githost#1197)", async () => {
    const LEAD = AGENT_IDS + 9_001;
    const MAKER = AGENT_IDS + 9_002;
    const lead = acting(LEAD, "read", OTHER);
    const maker = acting(MAKER, "write", OWNER);
    const other = acting(OTHER, "write");
    /** Whose move it is once `by` has written, naming `names`, where the lead was asked to review. */
    const after = (by: Issues.Acting, names: readonly number[]) =>
      withCollab((access) => {
        const n = open(access, "feature", false, maker).number;
        PullsOps.requestReviewers(
          access,
          maker,
          { number: n, accounts: [LEAD], teams: [], mode: "add" },
          T0 + 1,
        );
        IssuesOps.commentOn(
          access,
          by,
          { number: n, body: "Could you look at this?", mentions: names },
          PullsOps.turnAt(access, n, T0 + 2),
        );
        PullsOps.refreshWaiting(access, n);
        return PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      });
    const author = { kind: "author", accounts: [MAKER] };
    const leads = { kind: "reviewers", accounts: [LEAD] };
    expect({
      toLead: await after(other, [LEAD]),
      toBoth: await after(other, [LEAD, MAKER]),
      toNobody: await after(other, []),
      // The lead's own answer is for the author, whomever it names.
      byLead: await after(lead, [LEAD]),
    }).toEqual({
      toLead: leads,
      toBoth: author,
      toNobody: author,
      byLead: author,
    });
  });

  it("orders turns in the same millisecond: a reply stamped with the review's clock still hands the turn back", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const at = T0 + 5;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "REQUEST_CHANGES", body: "Add a test." },
        at,
      );
      const waiting = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const reply = IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "Done.", mentions: [] },
        PullsOps.turnAt(access, n, at),
      );
      PullsOps.refreshWaiting(access, n);
      const answered = PullsSql.select(access.context.sql, 1001, n)?.waitingOn;
      const line = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { body: "And here.", path: "a.ts", line: 1, side: "RIGHT" },
        at,
      );
      const edited = PullsOps.editLineComment(
        access,
        owner,
        line.commentId,
        "And here, please.",
        at,
      );
      return {
        reviewAt: review.submittedAt,
        replyAt: reply.createdAt,
        lineAt: line.createdAt,
        editedAt: edited.updatedAt,
        waiting,
        answered,
        back: PullsSql.select(access.context.sql, 1001, n)?.waitingOn,
      };
    });
    expect(out.reviewAt).toBe(T0 + 5);
    expect(out.replyAt).toBe(T0 + 6);
    expect(out.lineAt).toBe(T0 + 7);
    expect(out.editedAt).toBe(T0 + 8);
    expect(out.waiting).toEqual({ kind: "author", accounts: [AGENT] });
    expect(out.answered).toEqual({ kind: "reviewers", accounts: [OWNER] });
    expect(out.back).toEqual({ kind: "author", accounts: [AGENT] });
  });

  it("reads a pull's conversation once for when a turn happens and once for whose move it is, however long it is", async () => {
    /** Rows a reply's turn and the waiting-on after it read, beside `said` line comments by a reviewer. */
    const replyBeside = (said: number) =>
      withCollab((access) => {
        const { sql } = access.context;
        const n = open(access).number;
        for (let i = 0; i < said; i++)
          PullsOps.commentOnLine(
            access,
            owner,
            n,
            { path: "a.ts", line: 1, body: "Why?" },
            T0 + 1 + i,
          );
        const cursors: { readonly rowsRead: number }[] = [];
        const counting = new Proxy(sql, {
          get: (target, key): unknown =>
            key === "exec"
              ? (query: string, ...values: unknown[]) => {
                  const cursor = target.exec(query, ...values);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, key, target),
        });
        const counted = {
          ...access,
          context: { ...access.context, sql: counting },
        };
        const at = PullsOps.turnAt(counted, n, T0 + 1);
        IssuesOps.commentOn(
          access,
          agent,
          { number: n, body: "Answered.", mentions: [] },
          at,
        );
        PullsOps.refreshWaiting(counted, n);
        return {
          rows: cursors.reduce((sum, c) => sum + c.rowsRead, 0),
          waiting: PullsSql.select(sql, 1001, n)?.waitingOn,
        };
      });
    const few = await replyBeside(10);
    const many = await replyBeside(210);
    // The author answered the reviewer's round, so the turn is theirs again.
    expect(few.waiting).toEqual({ kind: "reviewers", accounts: [OWNER] });
    expect(many.waiting).toEqual(few.waiting);
    // Two reads of the conversation, a row a comment each (it was six).
    expect((many.rows - few.rows) / 200).toBeLessThan(2.5);
  });

  it("says how an author stands when they rewrite their own words, and leaves it when someone else does", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      // The same agent, once its access is gone.
      const left: Issues.Acting = {
        ...agent,
        role: "read",
        relation: "none",
      };
      const n = open(access).number;
      const commentId = IssuesOps.commentOn(
        access,
        agent,
        { number: n, body: "Mine.", mentions: [] },
        T0 + 1,
      ).commentId;
      const { reviewId } = PullsOps.submitReview(
        access,
        agent,
        n,
        { event: "COMMENT", body: "Read." },
        T0 + 2,
      );
      const line = PullsOps.commentOnLine(
        access,
        agent,
        n,
        { body: "Here.", path: "a.ts", line: 1, side: "RIGHT" },
        T0 + 3,
      ).commentId;
      const edit = (who: Issues.Acting, body: string, now: number) => {
        IssuesOps.editIssue(
          access,
          who,
          { number: n, patch: { body }, mentions: [] },
          now,
        );
        IssuesOps.editComment(
          access,
          who,
          { commentId, body, mentions: [] },
          now,
        );
        PullsOps.editLineComment(access, who, line, body, now);
      };
      const stands = () => [
        IssuesSql.select(sql, 1001, n)?.authorRelation,
        IssuesSql.selectComment(sql, 1001, commentId)?.authorRelation,
        PullsSql.selectReviewComment(sql, 1001, line)?.authorRelation,
        PullsSql.selectReview(sql, 1001, n, reviewId)?.authorRelation,
      ];
      const wrote = stands();
      edit(owner, "Tidied.", T0 + 4);
      const byAnother = stands();
      edit(left, "Rewritten.", T0 + 5);
      PullsOps.editReview(access, left, n, reviewId, "Rewritten.", T0 + 5);
      const byItself = stands();
      // Its earlier words brought back, by itself, once it has access again.
      IssuesOps.restoreVersion(
        access,
        agent,
        { thingId: "comment/" + String(commentId), version: 1 },
        T0 + 6,
      );
      return {
        wrote,
        byAnother,
        byItself,
        restored: IssuesSql.selectComment(sql, 1001, commentId)?.authorRelation,
      };
    });
    const collaborator = Array.from({ length: 4 }, () => agent.relation);
    expect(out.wrote).toEqual(collaborator);
    expect(out.byAnother).toEqual(collaborator);
    expect(out.byItself).toEqual(["none", "none", "none", "none"]);
    expect(out.restored).toBe(agent.relation);
  });

  it("keeps a pending review to its author and keeps its ids when submitted", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const pending = PullsOps.submitReview(
        access,
        owner,
        n,
        { comments: [{ path: "a.ts", line: 3, body: "Hmm." }] },
        T0 + 1,
      );
      const others = PullsSql.selectReviews(access.context.sql, 1001, n, 0, 10)
        .items.length;
      const otherSees = PullsOps.pendingReview(access, reader, n);
      const comments = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        OLDEST_FIRST,
        null,
        10,
      ).items.length;
      const submitted = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        "See inline.",
        T0 + 2,
      );
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        OLDEST_FIRST,
        null,
        10,
      ).items;
      return { pending, others, otherSees, comments, submitted, lines };
    });
    expect(out.pending.state).toBe("PENDING");
    expect(out.others).toBe(0);
    expect(out.otherSees).toBeUndefined();
    expect(out.comments).toBe(0);
    expect(out.submitted.reviewId).toBe(out.pending.reviewId);
    expect(out.submitted.state).toBe("COMMENTED");
    expect(out.lines.map((c) => [c.path, c.line, c.reviewId])).toEqual([
      ["a.ts", 3, out.pending.reviewId],
    ]);
  });
});

describe("pulls: a pending review's draft comments", () => {
  it("reads, edits and deletes a draft by the id it keeps, and the review's body, for its author alone", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      ).reviewId;
      const drafts = PullsOps.draftsOf(access, owner, n, review) ?? [];
      const [first = 0, second = 0] = drafts.map((c) => c.commentId);
      const others = {
        review: PullsOps.draftsOf(access, reader, n, review),
        comment: PullsOps.draft(access, reader, first),
        signedOut: PullsOps.draft(access, null, first),
        edit: thrown(() =>
          PullsOps.editLineComment(access, reader, first, "Mine?", T0 + 2),
        ).status,
        remove: thrown(() =>
          PullsOps.deleteLineComment(access, reader, first, T0 + 2),
        ).status,
        body: thrown(() =>
          PullsOps.editReview(access, reader, n, review, "Mine?", T0 + 2),
        ).status,
      };
      const edited = PullsOps.editLineComment(
        access,
        owner,
        first,
        "Hmm, why?",
        T0 + 2,
      );
      PullsOps.deleteLineComment(access, owner, second, T0 + 3);
      const body = PullsOps.editReview(
        access,
        owner,
        n,
        review,
        "Two things.",
        T0 + 4,
      );
      const sent = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        undefined,
        T0 + 5,
      );
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        OLDEST_FIRST,
        null,
        10,
      ).items.map((c) => [c.commentId, c.body]);
      const after = PullsOps.draft(access, owner, first);
      return {
        review,
        drafts,
        first,
        others,
        edited,
        body,
        sent,
        lines,
        after,
      };
    });
    expect(out.drafts.map((c) => [c.path, c.line, c.reviewId])).toEqual([
      ["a.ts", 3, out.review],
      ["b.ts", 7, out.review],
    ]);
    expect(out.others).toEqual({
      review: undefined,
      comment: undefined,
      signedOut: undefined,
      edit: 404,
      remove: 404,
      body: 404,
    });
    expect(out.edited.body).toBe("Hmm, why?");
    expect([out.body.state, out.body.body]).toEqual(["PENDING", "Two things."]);
    expect([out.sent.reviewId, out.sent.body]).toEqual([
      out.review,
      "Two things.",
    ]);
    expect(out.lines).toEqual([[out.first, "Hmm, why?"]]);
    expect(out.after).toBeUndefined();
  });

  it("edits and removes a draft by its id, the author's alone, and submits what's left", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      );
      const ids = (
        PullsOps.pendingReview(access, owner, n)?.comments ?? []
      ).map((c) => c.commentId);
      const [first = 0, second = 0] = ids;
      const stranger = thrown(() =>
        PullsOps.changePendingComment(
          access,
          reader,
          n,
          first,
          drafted("Mine?"),
          T0 + 2,
        ),
      ).status;
      const missing = thrown(() =>
        PullsOps.changePendingComment(
          access,
          owner,
          n,
          999_999,
          drafted("x"),
          T0 + 2,
        ),
      ).status;
      PullsOps.changePendingComment(
        access,
        owner,
        n,
        first,
        drafted("Hmm, why?"),
        T0 + 2,
      );
      const mentioning = thrown(() =>
        PullsOps.changePendingComment(
          access,
          owner,
          n,
          first,
          { body: "@x look", mentions: [AGENT] },
          T0 + 2,
        ),
      ).status;
      PullsOps.changePendingComment(access, owner, n, second, null, T0 + 3);
      const left = PullsOps.pendingReview(access, owner, n)?.comments;
      PullsOps.submitPending(access, owner, n, "COMMENT", "", T0 + 4);
      const lines = PullsSql.selectReviewComments(
        access.context.sql,
        1001,
        n,
        OLDEST_FIRST,
        null,
        10,
      ).items.map((c) => [c.commentId, c.path, c.body]);
      return { ids, stranger, missing, mentioning, left, lines };
    });
    expect(out.ids).toHaveLength(2);
    expect(out.stranger).toBe(404);
    expect(out.missing).toBe(404);
    // A draft's edit names no one, as adding a draft doesn't: mentions come at submit.
    expect(out.mentioning).toBe(422);
    expect(out.left?.map((c) => [c.commentId, c.path, c.body])).toEqual([
      [out.ids[0], "a.ts", "Hmm, why?"],
    ]);
    expect(out.lines).toEqual([[out.ids[0], "a.ts", "Hmm, why?"]]);
  });
});

describe("pulls: two tabs editing the same text", () => {
  it("refuses a line comment's, a draft's and a review's edit when the text changed since it was read", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const line = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { body: "First", path: "a.ts", line: 1, side: "RIGHT" },
        T0 + 1,
      ).commentId;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "First" },
        T0 + 2,
      ).reviewId;
      const pending = PullsOps.submitReview(
        access,
        owner,
        n,
        { body: "First", comments: [{ path: "a.ts", line: 3, body: "First" }] },
        T0 + 3,
      ).reviewId;
      const draft =
        PullsOps.draftsOf(access, owner, n, pending)?.[0]?.commentId ?? 0;
      const onLine = (id: number) => (body: string, was: string) =>
        PullsOps.editLineComment(access, owner, id, body, T0 + 4, was).body;
      const onReview = (id: number) => (body: string, was: string) =>
        PullsOps.editReview(access, owner, n, id, body, T0 + 4, was).body;
      return [
        onLine(line),
        onLine(draft),
        onReview(review),
        onReview(pending),
      ].map((edit) => [
        edit("Second", "First"),
        thrown(() => edit("Mine", "First")).status,
        edit("Mine", "Second"),
      ]);
    });
    expect(out).toEqual(Array(4).fill(["Second", 409, "Mine"]));
  });
});

describe("pulls: threads and merging", () => {
  it("puts a reply where the comment it answers is, whatever it says (a missing pull is 404)", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, side: "LEFT", body: "Why?" },
        T0 + 1,
      );
      const reply = PullsOps.commentOnLine(
        access,
        agent,
        n,
        { path: "", line: 9, body: "Because.", inReplyTo: root.commentId },
        T0 + 2,
      );
      // Threads don't nest: a reply to the reply answers the thread's root.
      const again = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "", line: 1, body: "Why, though?", inReplyTo: reply.commentId },
        T0 + 3,
      );
      const elsewhere = thrown(() =>
        PullsOps.commentOnLine(
          access,
          agent,
          n + 1,
          { path: "", line: 1, body: "?", inReplyTo: root.commentId },
          T0 + 3,
        ),
      ).status;
      return { reply, again, elsewhere };
    });
    expect([out.reply.inReplyTo, out.again.inReplyTo]).toEqual([
      out.reply.inReplyTo,
      out.reply.inReplyTo,
    ]);
    expect(out.again.path).toBe("a.ts");
    expect([out.reply.path, out.reply.line, out.reply.side]).toEqual([
      "a.ts",
      1,
      "LEFT",
    ]);
    expect(out.elsewhere).toBe(404);
  });

  it("says on the pull page which agents a comment mentions, and who hasn't heard it", async () => {
    const mentioned = await withCollab((access) => {
      const { number } = open(access);
      const agent = AGENT_IDS + 7;
      IssuesOps.commentOn(
        access,
        owner,
        { number, body: "@lead, look", mentions: [agent] },
        T0,
      );
      return PullsOps.readPullPage(access, owner, number, {})
        .timeline.head.flatMap((i) =>
          i.kind === "comment" ? (i.comment.mentioned ?? []) : [],
        )
        .map((m) => [m.accountId === agent, m.heard]);
    });
    expect(mentioned).toEqual([[true, null]]);
  });

  it("gives the pull page its newest threads in order, and says older ones are left out", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const read = () => PullsOps.readPullPage(access, owner, n, {}).threads;
      const roots = Array.from(
        { length: Pulls.PAGE_THREADS + 2 },
        (_, i) =>
          PullsOps.commentOnLine(
            access,
            owner,
            n,
            { path: "a.ts", line: i + 1, body: `Line ${String(i + 1)}` },
            T0 + i,
          ).commentId,
      );
      const page = read();
      const { unresolved } = PullsOps.readPullPage(access, owner, n, {});
      const other = open(access, "other").number;
      PullsOps.commentOnLine(
        access,
        owner,
        other,
        { path: "a.ts", line: 1, body: "One" },
        T0,
      );
      return {
        roots,
        ids: page.items.map((t) => t.threadId),
        next: page.next,
        unresolved,
        whole: PullsOps.readPullPage(access, owner, other, {}).threads.next,
      };
    });
    expect(out.ids).toEqual(out.roots.slice(2));
    expect(out.next).not.toBeNull();
    // Counted whether or not the page holds them.
    expect(out.unresolved).toBe(out.roots.length);
    expect(out.whole).toBeNull();
  });

  it("reads a thread by its root, chained replies too, with `more` past the cap, and ends a page past its bytes", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const big = "x".repeat(1000);
      // Three threads; the first has a reply to a reply, and 4 comments in all.
      const roots = [1, 2, 3].map((i) =>
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          { path: "a.ts", line: i, body: big },
          T0 + i,
        ),
      );
      const first = roots[0];
      if (first === undefined) throw new Error("three roots");
      let parent = first.commentId;
      for (let i = 0; i < 3; i++)
        parent = PullsOps.commentOnLine(
          access,
          agent,
          n,
          { path: "a.ts", line: 1, body: big, inReplyTo: parent },
          T0 + 10 + i,
        ).commentId;
      const all = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 1 << 20);
      // 3500 bytes: the first thread (3 comments shown) fits, the second would pass it.
      const tight = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 3500);
      const rest = PullsSql.selectThreads(
        sql,
        1001,
        n,
        Number(tight.next),
        10,
        3,
        3500,
      );
      // One thread over the budget alone still comes: a page is never empty while threads remain.
      const alone = PullsSql.selectThreads(sql, 1001, n, 0, 10, 3, 10);
      return {
        all,
        tight,
        rest,
        alone,
        root: PullsSql.selectThreadRoot(sql, parent),
        first: first.commentId,
      };
    });
    expect(out.all.items.map((t) => [t.comments.length, t.more])).toEqual([
      [3, true],
      [1, false],
      [1, false],
    ]);
    expect(out.all.next).toBeNull();
    expect(out.tight.items).toHaveLength(1);
    expect(out.tight.next).toBe(String(out.first));
    // The other two fit the budget together: the last page.
    expect(out.rest.items).toHaveLength(2);
    expect(out.rest.next).toBeNull();
    expect(out.alone.items).toHaveLength(1);
    expect(out.root).toBe(out.first);
  });

  it("says who may resolve a thread exactly as resolving it does, its author's right gone once it's locked (githost#614)", async () => {
    const out = await withCollab((access) => {
      const { number: n } = PullsOps.openPull(
        access,
        reader,
        {
          create: {
            title: "Mine",
            head: { ref: "mine", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      );
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 1,
      ).commentId;
      const outsider = acting(OTHER + 1, "read");
      const all = [owner, agent, reader, outsider];
      let at = T0 + 2;
      const told = () =>
        [...all, null].map(
          (who) => PullsOps.thread(access, who, n, root)?.canResolve,
        );
      const done = () =>
        all.map((who) => {
          try {
            PullsOps.resolveThread(access, who, root, true, at++);
            PullsOps.resolveThread(access, who, root, false, at++);
            return true;
          } catch {
            return false;
          }
        });
      const open = [told(), done()];
      access.context.sql.exec(
        "UPDATE issues SET locked = 1 WHERE number = ?",
        n,
      );
      return { open, locked: [told(), done()] };
    });
    expect(out.open).toEqual([
      [true, true, true, false, false],
      [true, true, true, false],
    ]);
    expect(out.locked).toEqual([
      [true, true, false, false, false],
      [true, true, false, false],
    ]);
  });

  it("reads one review, its comments, one thread and the repository's comments by id", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const m = open(access, "other").number;
      const r = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          comments: [
            { path: "a.ts", line: 3, body: "Hmm." },
            { path: "b.ts", line: 7, body: "Typo." },
          ],
        },
        T0 + 1,
      );
      const loose = PullsOps.commentOnLine(
        access,
        agent,
        m,
        { path: "c.ts", line: 1, body: "Elsewhere." },
        T0 + 2,
      );
      // The agent's pending review is theirs to read by id, and nobody else's.
      PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "a.ts", line: 4, body: "Draft." }] },
        T0 + 3,
      );
      const pendingId =
        PullsOps.pendingReview(access, agent, n)?.review.reviewId ?? 0;
      const ofReview = PullsSql.selectReviewCommentsOf(
        sql,
        1001,
        n,
        r.reviewId,
        0,
        1,
      );
      const ofReviewRest = PullsSql.selectReviewCommentsOf(
        sql,
        1001,
        n,
        r.reviewId,
        Number(ofReview.next),
        1,
      );
      const firstComment = ofReview.items[0]?.commentId ?? 0;
      return {
        review: PullsOps.review(access, null, n, r.reviewId)?.state,
        wrongPull: PullsOps.review(access, null, m, r.reviewId),
        mine: PullsOps.review(access, agent, n, pendingId)?.state,
        notYours: PullsOps.review(access, reader, n, pendingId),
        signedOut: PullsOps.review(access, null, n, pendingId),
        ofReview: ofReview.items.map((c) => c.body),
        ofReviewRest: [
          ofReviewRest.items.map((c) => c.body),
          ofReviewRest.next,
        ],
        otherPull: PullsSql.selectReviewCommentsOf(
          sql,
          1001,
          m,
          r.reviewId,
          0,
          10,
        ).items.length,
        thread: PullsOps.thread(access, null, n, firstComment)?.comments.map(
          (c) => c.body,
        ),
        threadElsewhere: PullsOps.thread(access, null, m, firstComment),
        repo: PullsSql.selectRepoReviewComments(
          sql,
          1001,
          OLDEST_FIRST,
          null,
          10,
        ).items.map((c) => [c.pull, c.body]),
        one: PullsSql.selectReviewComment(sql, 1001, loose.commentId)?.body,
        n,
        m,
      };
    });
    expect(out.review).toBe("COMMENTED");
    expect(out.wrongPull).toBeUndefined();
    expect(out.mine).toBe("PENDING");
    expect(out.notYours).toBeUndefined();
    expect(out.signedOut).toBeUndefined();
    expect(out.ofReview).toEqual(["Hmm."]);
    expect(out.ofReviewRest).toEqual([["Typo."], null]);
    expect(out.otherPull).toBe(0);
    expect(out.thread).toEqual(["Hmm."]);
    expect(out.threadElsewhere).toBeUndefined();
    // Every pull's submitted comments, oldest first; a pending review's drafts aren't among them.
    expect(out.repo).toEqual([
      [out.n, "Hmm."],
      [out.n, "Typo."],
      [out.m, "Elsewhere."],
    ]);
    expect(out.one).toBe("Elsewhere.");
  });

  it("leaves a locked pull's threads to those who write here: its author reading only is refused", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 1,
      );
      // The pull's author, now holding only read.
      const author = acting(AGENT, "read", OWNER);
      // Unlocked, its author resolves and reopens it.
      PullsOps.resolveThread(access, author, root.commentId, true, T0 + 2);
      const asResolved = PullsSql.selectReviewComment(
        access.context.sql,
        root.repoId,
        root.commentId,
      )?.threadResolved;
      PullsOps.resolveThread(access, author, root.commentId, false, T0 + 2);
      const asReopened = PullsSql.selectReviewComment(
        access.context.sql,
        root.repoId,
        root.commentId,
      )?.threadResolved;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 3,
      );
      const locked = thrown(() =>
        PullsOps.resolveThread(access, author, root.commentId, true, T0 + 4),
      ).status;
      PullsOps.resolveThread(access, owner, root.commentId, true, T0 + 5);
      // Resolving what's already resolved changes nothing, and says nothing.
      PullsOps.resolveThread(access, owner, root.commentId, true, T0 + 6);
      return {
        asResolved,
        asReopened,
        locked,
        resolved: PullsSql.selectThreadRow(access.context.sql, root.commentId)
          ?.resolvedAt,
        timeline: access.context.sql
          .exec<{ actor: number | null; data: string }>(
            "SELECT actor_id AS actor, data FROM issue_events WHERE number = ? AND json_extract(data, '$.event') LIKE 'review_thread_%' ORDER BY rowid",
            n,
          )
          .toArray()
          .map((r): [number | null, unknown] => [r.actor, JSON.parse(r.data)]),
        root: root.commentId,
      };
    });
    // Each comment reads whether its thread is resolved.
    expect([out.asResolved, out.asReopened]).toEqual([true, false]);
    // The pull's timeline says each change, by whom, and which thread (githost#18).
    expect(out.timeline).toEqual([
      [AGENT, { event: "review_thread_resolved", threadId: out.root }],
      [AGENT, { event: "review_thread_unresolved", threadId: out.root }],
      [OWNER, { event: "review_thread_resolved", threadId: out.root }],
    ]);
    expect(out.locked).toBe(403);
    expect(out.resolved).toBe(T0 + 5);
  });

  it("takes no line comment on a locked pull from someone who can't write here", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      IssuesOps.lockIssue(
        access,
        owner,
        n,
        { locked: true, reason: "too heated" },
        T0 + 1,
      );
      const line = { path: "a.ts", line: 1, body: "And another thing" };
      return {
        reader: thrown(() =>
          PullsOps.commentOnLine(access, reader, n, line, T0 + 2),
        ).status,
        writer: PullsOps.commentOnLine(access, agent, n, line, T0 + 3).body,
      };
    });
    expect(out).toEqual({ reader: 403, writer: "And another thing" });
  });

  it("resolves a thread, whose reply is where it is, and closes the issue part on merge", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 1,
      );
      PullsOps.commentOnLine(
        access,
        agent,
        n,
        { path: "a.ts", line: 1, body: "Because.", inReplyTo: root.commentId },
        T0 + 2,
      );
      const refused = thrown(() =>
        PullsOps.resolveThread(access, reader, root.commentId, true, T0 + 3),
      ).status;
      PullsOps.resolveThread(access, agent, root.commentId, true, T0 + 3);
      PullsOps.moveHead(
        access,
        agent,
        {
          number: n,
          head: C,
          base: A,
          forced: true,
          pastPaths: false,
          keepApprovals: false,
          act: agent.act,
        },
        T0 + 4,
      );
      const thread = PullsOps.threads(access, null, n, 0, 10).items[0];
      PullsOps.recordMerged(
        access,
        owner,
        n,
        {
          at: T0 + 5,
          by: owner.actor,
          oid: C,
          method: "squash",
        },
        null,
      );
      const merged = PullsSql.select(sql, 1001, n);
      return {
        refused,
        thread,
        merged,
        commit: PullsSql.selectCommitPulls(sql, C, 10),
        feed: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.merged'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
        closed: sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.closed'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
        timeline: sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM issue_events WHERE event = 'merged'",
          )
          .one().n,
        order: sql
          .exec<{ event: string }>(
            "SELECT event FROM issue_events WHERE number = ? AND event IN ('merged', 'closed') ORDER BY event_id",
            n,
          )
          .toArray()
          .map((r) => r.event),
      };
    });
    // GitHub's order, merged and then closed; the closing says merged and names the merge's commit
    // in the feed, its one PullRequestEvent for the merge.
    expect(out.order).toEqual(["merged", "closed"]);
    expect(out.closed).toMatchObject([
      { event: "closed", merged: true, commitOid: C },
    ]);
    // The feed says how and into what, with the base as a full ref; the timeline keeps the merge.
    expect(out.feed).toEqual([
      {
        event: "merged",
        commitOid: C,
        method: "squash",
        baseRef: "refs/heads/main",
      },
    ]);
    expect(out.timeline).toBe(1);
    expect(out.refused).toBe(403);
    expect(out.thread?.comments.length).toBe(2);
    expect(out.thread?.resolved?.by).toMatchObject({ accountId: AGENT });
    expect(out.thread?.comments.map((c) => c.originalLine)).toEqual([1, 1]);
    expect(out.merged?.merged?.method).toBe("squash");
    expect(out.merged?.issue.state).toBe("closed");
    expect(out.merged?.issue.mergedAt).toBe(T0 + 5);
    expect(out.merged?.waitingOn).toEqual({ kind: "nobody", accounts: [] });
    expect(out.commit).toEqual([1]);
  });

  it("ignores the engine's facts for a head that has moved on", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const facts = {
        head: A,
        mergeable: "clean",
        rebaseable: true,
        commits: 1,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
      } as const;
      const stale = PullsOps.recordFacts(access, n, facts, T0);
      const fresh = PullsOps.recordFacts(
        access,
        n,
        {
          ...facts,
          head: B,
          mergeable: "conflicting",
        },
        T0,
      );
      return {
        stale,
        fresh,
        pull: PullsSql.select(access.context.sql, 1001, n),
      };
    });
    expect(out.stale).toBe(false);
    expect(out.fresh).toBe(true);
    expect(out.pull?.mergeable).toBe("conflicting");
    expect(out.pull?.waitingOn.kind).toBe("author");
  });

  it("writes the engine's facts once, with whose move they make it, and not again while they hold", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const { sql } = access.context;
      const facts = {
        head: B,
        mergeable: "conflicting",
        rebaseable: true,
        commits: 1,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
      } as const;
      const at = (): number | undefined =>
        sql
          .exec<{ version: number }>(
            "SELECT version FROM pulls WHERE number = ?",
            n,
          )
          .toArray()[0]?.version;
      const versions = [at()];
      for (const f of [
        facts,
        facts,
        // Only its rebase differs, which no list shows.
        { ...facts, rebaseable: false },
        { ...facts, mergeable: "clean", rebaseable: false } as const,
      ]) {
        PullsOps.recordFacts(access, n, f, T0);
        versions.push(at());
      }
      return {
        moved: versions.slice(1).map((v, i) => (v ?? 0) - (versions[i] ?? 0)),
        pull: PullsSql.select(sql, 1001, n),
      };
    });
    expect(out.moved).toEqual([1, 0, 1, 1]);
    expect(out.pull?.mergeable).toBe("clean");
    expect(out.pull?.waitingOn.kind).toBe("reviewers");
  });
});

describe("pulls: each reviewer's standing review", () => {
  it("keeps each reviewer's latest verdict over later comments, reads a dismissal, and caps with a true count", async () => {
    const other = acting(OTHER, "write");
    const out = await withCollab((access) => {
      const n = open(access).number;
      const approval = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      // A later remark doesn't hide the approval.
      PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "COMMENT", body: "One more thought." },
        T0 + 2,
      );
      const remark = PullsOps.submitReview(
        access,
        other,
        n,
        { event: "COMMENT", body: "Looking." },
        T0 + 3,
      );
      const first = PullsOps.readPullPage(access, owner, n, {}).verdicts;
      const changes = PullsOps.submitReview(
        access,
        other,
        n,
        { event: "REQUEST_CHANGES", body: "Not yet." },
        T0 + 4,
      );
      PullsOps.dismissReview(
        access,
        owner,
        n,
        approval.reviewId,
        "Stale.",
        T0 + 5,
      );
      const later = PullsOps.readPullPage(access, owner, n, {}).verdicts;
      const capped = PullsSql.selectReviewerVerdicts(
        access.context.sql,
        1001,
        n,
        1,
      );
      const states = (v: Pulls.Verdicts) =>
        v.items.map((r) => [r.reviewId, r.state]);
      return {
        approval: approval.reviewId,
        remark: remark.reviewId,
        changes: changes.reviewId,
        first: states(first),
        firstTotal: first.total,
        later: states(later),
        capped: states(capped),
        cappedTotal: capped.total,
        ended: later.items.find((r) => r.state === "DISMISSED")?.ended,
      };
    });
    expect(out.first).toEqual([
      [out.remark, "COMMENTED"],
      [out.approval, "APPROVED"],
    ]);
    expect(out.firstTotal).toBe(2);
    expect(out.later).toEqual([
      [out.changes, "CHANGES_REQUESTED"],
      [out.approval, "DISMISSED"],
    ]);
    expect(out.capped).toEqual([[out.changes, "CHANGES_REQUESTED"]]);
    expect(out.cappedTotal).toBe(2);
    expect(out.ended).toEqual({ was: "APPROVED", by: "dismiss" });
  });
});

describe("pulls: a line comment on the head it was read at", () => {
  it("refuses a comment read at another head, and a review's comment on another commit", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const onHead = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 2, body: "Here.", commitOid: B },
        T0 + 1,
      );
      const stale = thrown(() =>
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          { path: "a.ts", line: 2, body: "There.", commitOid: C },
          T0 + 2,
        ),
      ).status;
      // A reply sits where its parent does, whatever head it names.
      const reply = PullsOps.commentOnLine(
        access,
        owner,
        n,
        {
          path: "",
          line: 1,
          body: "Agreed.",
          commitOid: C,
          inReplyTo: onHead.commentId,
        },
        T0 + 3,
      );
      const mixed = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          {
            event: "COMMENT",
            comments: [{ path: "a.ts", line: 3, body: "Hm.", commitOid: C }],
          },
          T0 + 4,
        ),
      ).status;
      return {
        onHead: onHead.commitOid,
        stale,
        reply: reply.commitOid,
        mixed,
      };
    });
    expect(out.onHead).toBe(B);
    expect(out.stale).toBe(409);
    expect(out.reply).toBe(B);
    expect(out.mixed).toBe(422);
  });
});

describe("pulls: a comment on a whole file", () => {
  /** `access` whose engine says the pull changes `paths`. */
  function changing(
    access: Repo.ContextAccess,
    paths: readonly string[],
    truncated = false,
  ): Repo.ContextAccess {
    const { context } = access;
    return {
      ...access,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine: {
            ...noEngine,
            code<T>(_g: Granted, action: CodeAction) {
              if (action !== "mergeability")
                return Promise.reject(new Error("unexpected: " + action));
              // The engine's JSON for `mergeability`, which the caller types.
              return Promise.resolve({
                ok: true,
                value: { paths: { paths, truncated } },
              } as Engine.Answer<T>);
            },
          },
        },
      },
    };
  }
  const onFile = (path: string): Pulls.ReviewCommentCreate =>
    PullsParse.parseLineComment({
      path,
      body: "This belongs in another folder.",
      line: null,
      side: "LEFT",
      startLine: 2,
    });

  it("is taken on a file the diff has, and refused on one it doesn't", async () => {
    const out = await withCollab(async (plain) => {
      const n = open(plain).number;
      const ask = (path: string, truncated = false) =>
        withHunks(
          changing(plain, ["a.ts"], truncated),
          n,
          [onFile(path)],
          null,
        );
      return {
        taken: await ask("a.ts"),
        refused: await ask("b.ts").then(
          () => null,
          (error: unknown) =>
            error instanceof HttpError ? [error.status, error.message] : error,
        ),
        // Past the paths the engine lists, nobody can say it isn't there.
        cut: (await ask("b.ts", true)).length,
      };
    });
    // A side and a line to start from mean nothing on a whole file.
    expect(out.taken).toMatchObject([
      { path: "a.ts", line: null, side: undefined, startLine: undefined },
    ]);
    expect(out.refused).toEqual([
      422,
      "b.ts isn't in this pull request's diff: comment on a file it changes",
    ]);
    expect(out.cut).toBe(1);
  });

  it("keeps its replies on the file, and through a pending review", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const root = PullsOps.commentOnLine(
        access,
        agent,
        n,
        onFile("a.ts"),
        T0 + 1,
      );
      const reply = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "", line: 1, body: "Agreed.", inReplyTo: root.commentId },
        T0 + 2,
      );
      PullsOps.submitReview(access, owner, n, { body: "" }, T0 + 3);
      PullsOps.addPendingComment(access, owner, n, onFile("a.ts"), T0 + 3);
      const draft = PullsOps.pendingReview(access, owner, n)?.comments[0];
      const sent = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        "",
        T0 + 4,
      );
      const { sql, entity } = access.context;
      const drafted =
        draft === undefined
          ? undefined
          : PullsSql.selectReviewComment(sql, entity.repoId, draft.commentId);
      return { root, reply, draft, sent, drafted };
    });
    const whole = {
      path: "a.ts",
      subject: "file",
      line: null,
      originalLine: null,
      outdated: false,
    };
    expect(out.root).toMatchObject(whole);
    expect(out.reply).toMatchObject(whole);
    expect(out.draft).toMatchObject({ path: "a.ts", line: null });
    expect(out.drafted).toMatchObject({
      ...whole,
      reviewId: out.sent.reviewId,
    });
  });
});

describe("pulls: a line comment's diff hunk", () => {
  /** `access` whose engine answers `hunks` with `answer`, what it was asked kept. */
  function withEngine(
    access: Repo.ContextAccess,
    asked: Engine.Params[],
    answer: () => CodeActions["hunks"]["answer"],
  ): Repo.ContextAccess {
    const { context } = access;
    return {
      ...access,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine: {
            ...noEngine,
            code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
              if (action !== "hunks")
                return Promise.reject(new Error("unexpected: " + action));
              asked.push(params);
              // The engine's JSON for `hunks`, which the caller types.
              return Promise.resolve({
                ok: true,
                value: answer(),
              } as Engine.Answer<T>);
            },
          },
        },
      },
    };
  }
  const line = (over: Partial<Pulls.ReviewCommentCreate> = {}) => ({
    path: "a.ts",
    line: 2,
    body: "Here.",
    ...over,
  });

  it("is the engine's, one call for a review's comments, replies left to their thread", async () => {
    const out = await withCollab(async (plain) => {
      const n = open(plain).number;
      const asked: Engine.Params[] = [];
      const access = withEngine(plain, asked, () => [
        { diffHunk: "@@ -1 +1,2 @@\n a\n+b", position: 2 },
        { diffHunk: "@@ -99 +99 @@\n-c", position: 1 },
      ]);
      const comments = await withHunks(
        access,
        n,
        [line(), line({ inReplyTo: 4 }), line({ line: 99, side: "LEFT" })],
        null,
      );
      return { asked, hunks: comments.map((c) => c.diffHunk) };
    });
    expect(out.asked).toEqual([
      {
        base: A,
        head: B,
        mergeBase: true,
        comments: [
          { path: "a.ts", line: 2, side: "RIGHT" },
          { path: "a.ts", line: 99, side: "LEFT" },
        ],
      },
    ]);
    expect(out.hunks).toEqual([
      "@@ -1 +1,2 @@\n a\n+b",
      undefined,
      "@@ -99 +99 @@\n-c",
    ]);
  });

  it("refuses a line the diff doesn't have, naming it", async () => {
    const refused = await withCollab((plain) => {
      const n = open(plain).number;
      const access = withEngine(plain, [], () => [
        { diffHunk: "@@", position: 1 },
        null,
      ]);
      return withHunks(
        access,
        n,
        [line(), line({ path: "b.ts", line: 99, side: "LEFT" })],
        null,
      ).then(
        () => null,
        (e: unknown) =>
          e instanceof HttpError ? [e.status, e.message] : [String(e)],
      );
    });
    expect(refused).toEqual([
      422,
      "b.ts line 99 of the old side isn't in this pull request's diff: comment on a line the diff shows",
    ]);
  });

  it("is left out when the engine fails or the head moves meanwhile, and the comment still stands", async () => {
    const out = await withCollab(async (plain) => {
      const n = open(plain).number;
      const hunk = [{ diffHunk: "@@", position: 1 }];
      const failed = await withHunks(
        withEngine(plain, [], () => {
          throw new Error("engine down");
        }),
        n,
        [line()],
        null,
      );
      const moved = await withHunks(
        withEngine(plain, [], () => {
          plain.context.sql.exec(
            "UPDATE pulls SET head_oid = ? WHERE number = ?",
            C,
            n,
          );
          return hunk;
        }),
        n,
        [line()],
        null,
      );
      // On a commit it names, the head's move changes nothing.
      const named = await withHunks(
        withEngine(plain, [], () => hunk),
        n,
        [line()],
        B,
      );
      return [failed, moved, named].map((cs) => cs.map((c) => c.diffHunk));
    });
    expect(out).toEqual([[undefined], [undefined], ["@@"]]);
  });
});

describe("pulls: how many reviews and line comments it has", () => {
  const kept = (sql: SqlStorage, n: number) =>
    PullsSql.selectReviewCounts(sql, n);
  /** The same, counted from the rows themselves. */
  const counted = (sql: SqlStorage, n: number) =>
    sql
      .exec<{ reviews: number; comments: number }>(
        "SELECT (SELECT COUNT(*) FROM reviews WHERE number = ?1 AND state <> 'DISMISSED') AS reviews, " +
          "(SELECT COUNT(*) FROM review_comments WHERE number = ?1 AND deleted_at IS NULL) AS comments",
        n,
      )
      .one();

  it("is kept right through a review, its dismissal and that undone, and a comment, its deletion, that undone, and its purge", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const steps: [string, unknown, unknown][] = [];
      const step = (name: string): void => {
        steps.push([name, kept(sql, n), counted(sql, n)]);
      };
      step("opened");
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      step("reviewed");
      PullsOps.dismissReview(access, owner, n, review.reviewId, "No.", T0 + 2);
      step("dismissed");
      PullsOps.restoreVersion(
        access,
        owner,
        { thingId: "review/" + String(review.reviewId), version: 1 },
        T0 + 3,
      );
      step("dismissal undone");
      const comment = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 4,
      );
      step("commented");
      PullsOps.deleteLineComment(access, owner, comment.commentId, T0 + 5);
      step("comment deleted");
      sql
        .exec(
          "UPDATE review_comments SET deleted_at = NULL WHERE comment_id = ? RETURNING comment_id",
          comment.commentId,
        )
        .toArray();
      step("deletion undone");
      PullsOps.deleteLineComment(access, owner, comment.commentId, T0 + 6);
      sql.exec("DELETE FROM review_comments").toArray();
      step("purged");
      return steps;
    });
    expect(out.map(([name, k]) => [name, k])).toEqual([
      ["opened", { reviews: 0, comments: 0 }],
      ["reviewed", { reviews: 1, comments: 0 }],
      ["dismissed", { reviews: 0, comments: 0 }],
      ["dismissal undone", { reviews: 1, comments: 0 }],
      ["commented", { reviews: 1, comments: 1 }],
      ["comment deleted", { reviews: 1, comments: 0 }],
      ["deletion undone", { reviews: 1, comments: 1 }],
      ["purged", { reviews: 1, comments: 0 }],
    ]);
    for (const [name, k, c] of out) expect([name, k]).toEqual([name, c]);
  });

  it("is counted once from what's stored when a repository from before it wakes, and a pull reads the same rows however many it has", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      /** The rows reading the whole pull takes. */
      const reads = (): number => {
        const cursors: { readonly rowsRead: number }[] = [];
        const counting = new Proxy(sql, {
          get: (target, key): unknown =>
            key === "exec"
              ? (query: string, ...values: unknown[]) => {
                  const cursor = target.exec(query, ...values);
                  cursors.push(cursor);
                  return cursor;
                }
              : Reflect.get(target, key, target),
        });
        PullsSql.select(counting, 1001, n);
        return cursors.reduce((sum, c) => sum + c.rowsRead, 0);
      };
      PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 1);
      PullsOps.commentOnLine(
        access,
        owner,
        n,
        { path: "a.ts", line: 1, body: "Why?" },
        T0 + 2,
      );
      const few = reads();
      for (let i = 0; i < 30; i++)
        PullsOps.commentOnLine(
          access,
          owner,
          n,
          { path: "a.ts", line: 1, body: "Again" },
          T0 + 3 + i,
        );
      // As a repository from before the counts has it: the rows, and neither the table nor a trigger.
      for (const { name } of sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'pull_review_counts_%'",
        )
        .toArray())
        sql.exec("DROP TRIGGER " + name).toArray();
      sql.exec("DROP TABLE pull_review_counts").toArray();
      sql.exec(reviewCounts).toArray();
      return {
        few,
        many: reads(),
        kept: kept(sql, n),
        counted: counted(sql, n),
      };
    });
    expect(out.kept).toEqual({ reviews: 1, comments: 31 });
    expect(out.kept).toEqual(out.counted);
    expect(out.many).toBe(out.few);
  });
});

describe("pulls: a pull's sessions", () => {
  it("reads only the newest sessions, oldest of them first, however many rows there are", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const { sql } = access.context;
      for (let i = 0; i < 25; i++)
        sql
          .exec(
            "INSERT INTO pull_sessions (number, session_id, agent_id, attached_at) VALUES (?, ?, ?, ?) RETURNING number",
            n,
            "s" + String(i).padStart(2, "0"),
            AGENT,
            T0 + i,
          )
          .toArray();
      return PullsSql.selectSessions(sql, n).map((x) => x.sessionId);
    });
    expect(out).toHaveLength(20);
    expect(out[0]).toBe("s05");
    expect(out[19]).toBe("s24");
  });
});

describe("pulls: every change can be undone", () => {
  it("restores a dismissed review, and a discarded pending review for its author only", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      PullsOps.dismissReview(
        access,
        owner,
        n,
        review.reviewId,
        "Too early.",
        T0 + 2,
      );
      const dismissed = PullsSql.select(
        access.context.sql,
        1001,
        n,
      )?.reviewState;
      PullsOps.restoreVersion(
        access,
        owner,
        { thingId: "review/" + String(review.reviewId), version: 1 },
        T0 + 3,
      );
      const restored = PullsSql.select(
        access.context.sql,
        1001,
        n,
      )?.reviewState;
      const pending = PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "b.ts", line: 2, body: "Note." }] },
        T0 + 4,
      );
      PullsOps.discardPending(access, agent, n, T0 + 5);
      const thing = {
        thingId: "pending/" + String(pending.reviewId),
        version: 1,
      };
      const stranger = thrown(() =>
        PullsOps.restoreVersion(access, owner, thing, T0 + 6),
      ).status;
      PullsOps.restoreVersion(access, agent, thing, T0 + 6);
      return {
        dismissed,
        restored,
        stranger,
        back: PullsOps.pendingReview(access, agent, n),
      };
    });
    expect(out.dismissed).toBe("none");
    expect(out.restored).toBe("approved");
    expect(out.stranger).toBe(403);
    expect(out.back?.comments.map((c) => c.body)).toEqual(["Note."]);
  });
});

describe("pulls: what a closed, merged or draft pull keeps", () => {
  it("keeps a closed pull's base and draft, takes a new base only as a branch here at its tip, and never reopens a merged pull", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/feature', ?)",
        B,
      );
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/dev', ?)", C);
      const n = open(access).number;
      const edit = (patch: Pulls.Patch) =>
        thrown(() =>
          PullsOps.editPull(
            access,
            owner,
            { number: n, patch, mentions: [] },
            T0 + 1,
          ),
        );
      const branch = (ref: string, repoId = 1001) => ({ ref, oid: D, repoId });
      const absent = edit({ base: branch("nope") }).status;
      const foreign = edit({ base: branch("dev", 999) }).status;
      // A base given at a stale oid is read at its tip, as main read it.
      const moved = PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { base: branch("dev") }, mentions: [] },
        T0 + 2,
      ).base;
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 3,
      );
      const closedBase = edit({ base: branch("main") }).status;
      const closedDraft = edit({ draft: true }).status;
      // Reopened through its issue part, then merged: never reopened again, by either route.
      IssuesOps.editIssue(
        access,
        owner,
        { number: n, patch: { state: "open" }, mentions: [] },
        T0 + 4,
      );
      PullsOps.recordMerged(
        access,
        owner,
        n,
        {
          at: T0 + 5,
          by: owner.actor,
          oid: C,
          method: "squash",
        },
        null,
      );
      const reopened = thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 6,
        ),
      );
      return {
        absent,
        foreign,
        moved,
        closedBase,
        closedDraft,
        reopened: [reopened.status, reopened.message],
        state: IssuesSql.selectRow(sql, n)?.state,
      };
    });
    expect(out).toEqual({
      absent: 422,
      foreign: 422,
      moved: { ref: "dev", oid: C, repoId: 1001 },
      closedBase: 422,
      closedDraft: 422,
      reopened: [422, "a merged pull request cannot be reopened"],
      state: "closed",
    });
  });

  it("never reopens a pull whose commits a removal let go of, and keeps none of them as roots", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      const n = open(access).number;
      const roots = (): string[] =>
        PullsSql.ROOTS.flatMap((q) =>
          sql
            .exec<{ oid: string }>(`SELECT oid FROM (${q})`)
            .toArray()
            .map((r) => r.oid),
        );
      const open1 = PullsSql.letGo(sql, n, T0 + 1);
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      const before = roots().length;
      const letGo = PullsSql.letGo(sql, n, T0 + 3);
      const reopened = thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 4,
        ),
      );
      return {
        open1,
        before,
        letGo,
        after: roots(),
        reopened: [reopened.status, reopened.message],
        state: IssuesSql.selectRow(sql, n)?.state,
      };
    });
    expect(out).toEqual({
      open1: null,
      before: 2,
      letGo: 0,
      after: [],
      reopened: [
        422,
        "this pull request's commits were removed for good: it cannot be reopened",
      ],
      state: "closed",
    });
  });

  it("refuses a head its base already holds by the refs' log, here or in a fork, and opens any other", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const move = (ref: string, old: string, to: string, forced: boolean) =>
        RefsSql.apply(
          sql,
          [{ name: "refs/heads/" + ref, old, new: to, forced }],
          { act: agent.act, reason: "push", session: null },
          T0,
          true,
        ).map((r) => r.ok);
      const opening = (
        head: string,
        oid: string,
        base: string,
        repoId = 1001,
      ) =>
        PullsOps.openPull(
          access,
          agent,
          {
            create: {
              title: "Wrap the header",
              head: { ref: head, oid, repoId },
              base: { ref: base, repoId: 1001 },
            },
            mentions: [],
          },
          T0,
        );
      const refused = (
        head: string,
        oid: string,
        base: string,
        repoId = 1001,
      ) => {
        const e = thrown(() => opening(head, oid, base, repoId));
        return [e.status, e.message];
      };
      const moved = [
        // main goes A to C, with a branch left at A and one of its own work at B.
        ...move("main", ZERO, A, false),
        ...move("idle", ZERO, A, false),
        ...move("topic", ZERO, B, false),
        ...move("main", A, C, false),
        // rewound held A too, until it was forced to C.
        ...move("rewound", ZERO, A, false),
        ...move("rewound", A, C, true),
      ];
      const before = PullsSql.selectOpenAtHead(sql, A, 10).length;
      return {
        moved,
        here: refused("idle", A, "main"),
        fork: refused("patch", A, "main", 2002),
        even: refused("patch", C, "main", 2002),
        proposed: thrown(() =>
          PullsOps.openProposal(
            access,
            agent,
            { base: "main", topic: "", head: A, title: "Old", body: "" },
            T0,
          ),
        ).status,
        none: [before, PullsSql.selectOpenAtHead(sql, A, 10).length],
        own: opening("topic", B, "main").head.oid,
        // The base let go of A, so A is something to propose again.
        letGo: opening("idle", A, "rewound").head.oid,
      };
    });
    expect(out).toEqual({
      moved: [true, true, true, true, true, true],
      here: [422, "No commits between main and idle"],
      fork: [422, "No commits between main and patch"],
      even: [422, "No commits between main and patch"],
      proposed: 422,
      none: [0, 0],
      own: B,
      letGo: A,
    });
  });

  it("takes a new base only where the pull could have been opened, and the one it has as no change", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const pull = open(access);
      const n = pull.number;
      for (const [name, oid] of [
        ["main", A],
        ["dev", C],
        [pull.head.ref, pull.head.oid],
        ["same", pull.head.oid],
      ] as const)
        sql.exec(
          "INSERT OR REPLACE INTO refs (name, oid) VALUES (?, ?)",
          "refs/heads/" + name,
          oid,
        );
      const rebase = (number: number, ref: string, title?: string) =>
        PullsOps.editPull(
          access,
          owner,
          {
            number,
            patch: { title, base: { ref, repoId: 1001 } },
            mentions: [],
          },
          T0 + 1,
        );
      const refused = (number: number, ref: string) => {
        const e = thrown(() => rebase(number, ref, "Not kept"));
        return [e.status, e.message];
      };
      const own = refused(n, pull.head.ref);
      const none = refused(n, "same");
      const onDev = rebase(n, "dev").base;
      // A second pull from the same head, into main, can't move onto the first's base.
      const second = open(access).number;
      const taken = refused(second, "dev");
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 2,
      );
      const closed = rebase(n, "dev", "Renamed");
      return {
        own,
        none,
        onDev,
        taken,
        closed: [closed.issue.title, closed.issue.state, closed.base.ref],
        kept: IssuesSql.selectRow(sql, second)?.title !== "Not kept",
      };
    });
    expect(out).toEqual({
      own: [422, "head and base are the same branch"],
      none: [422, "no commits between same and the pull request's head"],
      onDev: { ref: "dev", oid: C, repoId: 1001 },
      taken: [422, expect.stringContaining("a pull request already exists")],
      closed: ["Renamed", "closed", "dev"],
      kept: true,
    });
  });

  it("keeps an author's open proposals into one base apart by topic, and leaves a pull no edit changed untouched", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/dev', ?)", C);
      const propose = (base: string, topic: string) =>
        PullsOps.openProposal(
          access,
          agent,
          { base, topic, head: B, title: "Proposed", body: "" },
          T0,
        );
      const rebase = (number: number, ref: string, at: number) =>
        PullsOps.editPull(
          access,
          owner,
          { number, patch: { base: { ref, repoId: 1001 } }, mentions: [] },
          at,
        );
      const first = propose("main", "");
      const second = propose("dev", "");
      const other = propose("dev", "other");
      const refused = thrown(() => rebase(second, "main", T0 + 1));
      const same = rebase(second, "dev", T0 + 2);
      const moved = rebase(other, "main", T0 + 3);
      return {
        refused: [refused.status, refused.message],
        first,
        same: [same.base.ref, same.issue.updatedAt],
        moved: [moved.base.ref, moved.issue.updatedAt],
      };
    });
    expect(out).toEqual({
      refused: [
        422,
        `#${String(out.first)} is already its author's open proposal into main`,
      ],
      first: out.first,
      same: ["dev", T0],
      moved: ["main", T0 + 3],
    });
  });

  it("reopens through the issue route only under MAX_TRACKING open pulls on its head branch", async () => {
    const out = await withCollab((access) => {
      access.context.sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?), ('refs/heads/feature', ?)",
        A,
        B,
      );
      const n = open(access).number;
      PullsOps.editPull(
        access,
        owner,
        { number: n, patch: { state: "closed" }, mentions: [] },
        T0 + 1,
      );
      for (let i = 0; i < Pulls.MAX_TRACKING; i++)
        PullsOps.openPull(
          access,
          agent,
          {
            create: {
              title: "Also " + String(i),
              head: { ref: "feature", oid: B, repoId: 1001 },
              base: { ref: "b" + String(i), oid: A, repoId: 1001 },
            },
            mentions: [],
          },
          T0 + 2,
        );
      return thrown(() =>
        IssuesOps.editIssue(
          access,
          owner,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 3,
        ),
      ).message;
    });
    expect(out).toBe("a branch heads at most 100 open pull requests");
  });

  it("keeps the act that opened it: the account, what its chain and role were, and its credential", async () => {
    const credential = {
      kind: "token" as const,
      id: "t-agent",
      scopes: { contents: "write" as const, pull_requests: "write" as const },
      refs: [["agent/*"]],
      paths: [{ source: "this token", paths: ["docs/"] }],
    };
    const acts = await withCollab((access) => {
      const byAgent = PullsOps.openPull(
        access,
        withAct(acting(AGENT, "write", OWNER), {
          login: "octo/helper",
          credential,
        }),
        {
          create: {
            title: "Wrap the header",
            head: { ref: "wrap", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      const { sql } = access.context;
      return [byAgent, open(access).number].map((n) =>
        ActsSql.select(sql, PullsSql.selectAct(sql, n)),
      );
    });
    expect(acts[0]).toMatchObject({
      accountId: AGENT,
      ownerId: OWNER,
      login: "octo/helper",
      chain: [OWNER],
      role: "write",
      credential,
    });
    expect(acts[1]).toMatchObject({ accountId: AGENT, chain: [OWNER] });
  });

  it("turns auto-merge off when the pull becomes a draft, queued or not", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      MergeSql.putAutoMerge(
        access.context.sql,
        n,
        {
          method: "squash",
          commitTitle: null,
          commitMessage: null,
          enabledBy: { accountId: OWNER, ownerId: null },
        },
        owner.act,
        T0,
      );
      MergeQueueOps.pullEdited(
        access,
        Path.domainPath,
        n,
        { draft: true },
        "main",
        T0 + 1,
      );
      return MergeSql.selectAutoMerge(access.context.sql, n);
    });
    expect(out).toBeNull();
  });

  it("marked ready, it's merged by the auto-merge that waited for it", async () => {
    const attempts = await withCollab((access) => {
      const n = open(access, "feature", true).number;
      const { sql } = access.context;
      const auto = {
        method: "squash",
        commitTitle: null,
        commitMessage: null,
        enabledBy: { accountId: OWNER, ownerId: null },
      } as const;
      const ready = (now: number) => {
        MergeQueueOps.pullEdited(
          access,
          Path.domainPath,
          n,
          { draft: false },
          "main",
          now,
        );
        return queued(access).filter((m) => m.type === "merge/auto").length;
      };
      const without = ready(T0 + 1);
      MergeSql.putAutoMerge(sql, n, auto, owner.act, T0 + 2);
      return [without, ready(T0 + 3)];
    });
    expect(attempts).toEqual([0, 1]);
  });
});

describe("pulls: verdicts from the author's side", () => {
  it("records an approval or a change request from an agent acting for the author as theirs, submitted or pending, and refuses only the author's own", async () => {
    const out = await withCollab((access) => {
      const n = PullsOps.openPull(
        access,
        owner,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      ).number;
      // Delegated down the author's chain, though owned by someone else.
      const delegated = withAct(acting(OTHER, "write", PERSON), {
        chain: [OWNER],
      });
      const owned = PullsOps.submitReview(
        access,
        agent,
        n,
        { event: "APPROVE" },
        T0 + 1,
      ).state;
      const chained = PullsOps.submitReview(
        access,
        delegated,
        n,
        { event: "REQUEST_CHANGES", body: "Not yet." },
        T0 + 2,
      ).state;
      // A pending review, then its submission as a verdict.
      PullsOps.submitReview(
        access,
        agent,
        n,
        { comments: [{ path: "b.ts", line: 2, body: "Note." }] },
        T0 + 3,
      );
      const pending = PullsOps.submitPending(
        access,
        agent,
        n,
        "APPROVE",
        undefined,
        T0 + 4,
      ).state;
      const own = thrown(() =>
        PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 5),
      );
      return {
        owned,
        chained,
        pending,
        own: own.status,
        reviewers: PullsSql.selectVerdicts(access.context.sql, n)
          .map((v) => v.authorId)
          .sort((a, b) => a - b),
        page: [agent, owner].map(
          (who) =>
            PullsOps.readPullPage(access, who, n, {}).viewer.pull.approve
              .allowed,
        ),
      };
    });
    expect(out).toEqual({
      owned: "APPROVED",
      chained: "CHANGES_REQUESTED",
      pending: "APPROVED",
      own: 422,
      reviewers: [OTHER, agent.actor.accountId].sort((a, b) => a - b),
      page: [true, false],
    });
  });
});

describe("pulls: the page read", () => {
  it("puts a submitted review in the timeline and reads it with the window", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        { event: "APPROVE" },
        T0 + 1,
      );
      return {
        review,
        author: PullsOps.readPullPage(access, agent, n, {}),
        anonymous: PullsOps.readPullPage(access, null, n, {}).viewer.pull,
        reader: PullsOps.readPullPage(access, reader, n, {}).viewer.pull,
      };
    });
    const events = out.author.timeline.head.flatMap((item) =>
      item.kind === "event" ? [item.event.data] : [],
    );
    expect(events).toContainEqual({
      event: "reviewed",
      reviewId: out.review.reviewId,
      state: "APPROVED",
    });
    expect(out.author.reviews.map((r) => r.reviewId)).toEqual([
      out.review.reviewId,
    ]);
    expect(out.author.pull.reviewState).toBe("approved");
    expect(out.author.pending).toBeNull();
    expect(out.author.viewer.pull.review.allowed).toBe(true);
    expect(out.author.viewer.pull.approve.reason).toBe(
      "You can't approve your own pull request.",
    );
    expect(out.author.viewer.pull.resolve.allowed).toBe(true);
    // Whoever may comment may approve; a reader's doesn't count toward a merge, and dismisses nobody's.
    expect(out.reader.review.allowed).toBe(true);
    expect(out.reader.approve.allowed).toBe(true);
    expect(out.reader.dismiss.allowed).toBe(false);
    expect(out.anonymous.review.hint).toBe("Sign in to review.");
  });
});

describe("pulls: linked pull requests on an issue page", () => {
  it("reads a same-repository source with its draft, and a foreign one as ids only", async () => {
    const out = await withCollab((access) => {
      const issue = IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "Header" }, mentions: [] },
        T0,
      ).number;
      const pull = open(access, "feature", true).number;
      for (const [repoId, number] of [
        [1001, pull],
        [2002, 7],
      ] as const)
        IssuesSql.insertEvent(
          access.context.sql,
          issue,
          agent.actor,
          {
            event: "cross-referenced",
            sourceRepoId: repoId,
            sourceNumber: number,
          },
          T0 + 2,
        );
      return PullsOps.readIssuePage(
        access,
        null,
        issue,
        {},
      ).timeline.head.flatMap((item) =>
        item.kind === "event" && item.event.source !== null
          ? [item.event.source]
          : [],
      );
    });
    expect(out).toEqual([
      {
        repoId: 1001,
        number: 2,
        title: "Wrap the header",
        isPull: true,
        author: AGENT,
        state: "open",
        draft: true,
        mergedAt: null,
        closedAt: null,
        sentence: null,
      },
      {
        repoId: 2002,
        number: 7,
        title: null,
        isPull: null,
        author: null,
        state: null,
        draft: null,
        mergedAt: null,
        closedAt: null,
        sentence: null,
      },
    ]);
  });
});

describe("pulls: who's asked to look now, on reviews and line comments", () => {
  it("asks a writer's line comment's and review's mentioned to look now as a comment does, a pending review's at submit, and no one for a reader", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const line = { path: "a.ts", body: "@a look", line: 3 };
      const byWriter = PullsOps.commentOnLine(
        access,
        owner,
        n,
        { ...line, mentions: [21, 22] },
        T0 + 1,
      );
      const byReader = PullsOps.commentOnLine(
        access,
        reader,
        n,
        { ...line, mentions: [21, 22] },
        T0 + 2,
      );
      const review = PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a see",
          mentions: [21],
        },
        T0 + 3,
      );
      PullsOps.submitReview(
        access,
        owner,
        n,
        { body: "draft", comments: [line] },
        T0 + 4,
      );
      const pending = PullsOps.submitPending(
        access,
        owner,
        n,
        "COMMENT",
        undefined,
        T0 + 5,
        { mentions: [22] },
      );
      const payloads = (type: string) =>
        sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = ? ORDER BY seq",
            type,
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { reach?: unknown }).reach);
      const excerpts = (type: string) =>
        ReplicationOps.pending(access.context)
          .map(
            (r) =>
              JSON.parse(r.event) as {
                kind?: unknown;
                payload?: { excerpt?: { truncated: boolean } };
              },
          )
          .filter((e) => e.kind === type)
          .map((e) => e.payload?.excerpt?.truncated);
      return {
        commentExcerpts: excerpts("pulls.review_comment_created"),
        reviewExcerpts: excerpts("pulls.review_submitted"),
        writer: byWriter.reach,
        reader: byReader.reach,
        review: review.reach,
        pending: pending.reach,
        reread: PullsSql.selectReviewComment(sql, 1001, byWriter.commentId)
          ?.reach,
        comments: payloads("pulls.review_comment_created"),
        reviews: payloads("pulls.review_submitted"),
      };
    });
    expect(out.writer).toEqual([
      { accountId: 21, act: "now" },
      { accountId: 22, act: "now" },
    ]);
    expect(out.reader).toBeUndefined();
    expect(out.review).toEqual([{ accountId: 21, act: "now" }]);
    expect(out.pending).toEqual([{ accountId: 22, act: "now" }]);
    expect(out.reread).toEqual(out.writer);
    expect(out.comments).toEqual([
      { "21": "now", "22": "now" },
      { "*": "send" },
      // The pending review's draft comment: its mentions are told with the review, at submit.
      undefined,
    ]);
    expect(out.reviews).toEqual([{ "21": "now" }, { "22": "now" }]);
    // Every review comment and review carries an excerpt for the feed, none of them cut here.
    expect(out.commentExcerpts).toEqual([false, false, false]);
    expect(out.reviewExcerpts).toEqual([false, false]);
  });

  it("reads mentions off the wire, the first fifty once each", () => {
    const many = [21, 21, ...Array.from({ length: 60 }, (_, i) => 100 + i)];
    const line = PullsParse.parseLineComment({
      path: "a.ts",
      body: "@a look",
      line: 3,
      mentions: many,
    });
    const submit = PullsParse.parseSubmit({ event: "COMMENT", mentions: [21] });
    const review = PullsParse.parseReview({
      event: "COMMENT",
      body: "see",
      mentions: [22],
      comments: [{ path: "a.ts", body: "x", line: 1, mentions: [23] }],
    });
    expect(line.mentions).toEqual([21, ...many.slice(2, 51)]);
    expect(submit.mentions).toEqual([21]);
    expect(review.mentions).toEqual([22]);
    expect(review.comments?.[0]?.mentions).toEqual([23]);
  });

  it("tells each account a review mentions once, records them as mentioned, and refuses them on a draft", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const line = { path: "a.ts", body: "@a", line: 3, mentions: [21, 22] };
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a @c",
          mentions: [21, 23],
          comments: [line, { ...line, mentions: [21, 24] }],
        },
        T0 + 1,
      );
      const draft = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { body: "draft", comments: [line] },
          T0 + 2,
        ),
      ).status;
      const events = sql
        .exec<{ type: string; mentions: string | null }>(
          "SELECT type, mentions FROM repo_events WHERE type IN ('pulls.review_comment_created', 'pulls.review_submitted') ORDER BY seq",
        )
        .toArray()
        .map((r) => [
          r.type,
          r.mentions === null ? [] : (JSON.parse(r.mentions) as number[]),
        ]);
      const mentioned = sql
        .exec<{ account_id: number }>(
          "SELECT account_id FROM issue_mentions WHERE number = ? ORDER BY account_id",
          n,
        )
        .toArray()
        .map((r) => r.account_id);
      return { draft, events, mentioned };
    });
    expect(out.events).toEqual([
      ["pulls.review_comment_created", [21, 22]],
      ["pulls.review_comment_created", [24]],
      ["pulls.review_submitted", [23]],
    ]);
    expect(out.mentioned).toEqual([21, 22, 23, 24]);
    expect(out.draft).toBe(422);
  });

  it("tells at most fifty accounts a review, and asks the first five mentioned in each text to look now", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const ids = (from: number) =>
        Array.from({ length: 30 }, (_, i) => 100 + from + i);
      PullsOps.submitReview(
        access,
        owner,
        n,
        {
          event: "COMMENT",
          body: "@a",
          mentions: [21],
          comments: [
            { path: "a.ts", body: "@a", line: 1, mentions: [21, ...ids(0)] },
            { path: "a.ts", body: "x", line: 2, mentions: ids(30) },
          ],
        },
        T0 + 1,
      );
      const rows = sql
        .exec<{ type: string; mentions: string | null; payload: string }>(
          "SELECT type, mentions, payload FROM repo_events WHERE type IN ('pulls.review_comment_created', 'pulls.review_submitted') ORDER BY seq",
        )
        .toArray();
      const told = rows.flatMap((r) =>
        r.mentions === null ? [] : (JSON.parse(r.mentions) as number[]),
      );
      const firstReach = (
        JSON.parse(rows[0]?.payload ?? "{}") as {
          reach?: Record<string, string>;
        }
      ).reach;
      // A pending review refuses mentions on its summary, and on a draft added to it.
      const summary = thrown(() =>
        PullsOps.submitReview(
          access,
          owner,
          n,
          { body: "@a", mentions: [21] },
          T0 + 2,
        ),
      ).status;
      PullsOps.submitReview(access, owner, n, { body: "draft" }, T0 + 3);
      const added = thrown(() =>
        PullsOps.addPendingComment(
          access,
          owner,
          n,
          { path: "a.ts", body: "@a", line: 4, mentions: [21] },
          T0 + 4,
        ),
      ).status;
      return { told, firstReach, summary, added };
    });
    expect(new Set(out.told).size).toBe(50);
    expect(out.told).toHaveLength(50);
    // The first comment's first five, asked to look now.
    expect(out.firstReach).toEqual({
      "21": "now",
      "100": "now",
      "101": "now",
      "102": "now",
      "103": "now",
    });
    expect(out.summary).toBe(422);
    expect(out.added).toBe(422);
  });
});

describe("pulls: a pending review's comments added together", () => {
  it("adds them all in one write, or none when one is refused or they'd pass the review's limit", async () => {
    const out = await withCollab((access) => {
      const n = open(access).number;
      const count = (): number =>
        PullsOps.pendingReview(access, owner, n)?.comments.length ?? -1;
      PullsOps.submitReview(access, owner, n, { body: "draft" }, T0);
      PullsOps.addPendingComments(
        access,
        owner,
        n,
        [
          { path: "a.ts", body: "one", line: 1 },
          { path: "a.ts", body: "two", line: 2 },
        ],
        undefined,
        T0 + 1,
      );
      const two = count();
      // The second carries a mention, which waits for the submission: neither is added.
      const mixed = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          [
            { path: "a.ts", body: "three", line: 3 },
            { path: "a.ts", body: "@a", line: 4, mentions: [21] },
          ],
          undefined,
          T0 + 2,
        ),
      ).status;
      const afterMixed = count();
      const many = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          Array.from({ length: 99 }, (_, i) => ({
            path: "a.ts",
            body: "n" + String(i),
            line: 1,
          })),
          undefined,
          T0 + 3,
        ),
      ).status;
      // Another review's id: refused, nothing added.
      const other = thrown(() =>
        PullsOps.addPendingComments(
          access,
          owner,
          n,
          [{ path: "a.ts", body: "four", line: 1 }],
          987_654,
          T0 + 4,
        ),
      ).status;
      return { two, mixed, afterMixed, many, other, after: count() };
    });
    expect(out).toEqual({
      two: 2,
      mixed: 422,
      afterMixed: 2,
      many: 422,
      other: 404,
      after: 2,
    });
  });
});

describe("pulls: whose move it is, as the Tenant hears it", () => {
  it("sends the review entry again when a comment hands the turn to the author", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const repo = RepoSql.select(sql);
      if (repo === undefined) throw new Error("no repository row");
      const dest = "tenant:" + String(repo.tenantId);
      // The last review entry's waiting-on kind, as the Tenant would ingest it.
      const field = (v: unknown, k: string): unknown =>
        typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
      const lastKind = (): unknown => {
        const last = ReplicationOps.pending(access.context)
          .filter((r) => r.dest === dest)
          .map((r): unknown => JSON.parse(r.event))
          .filter((v) => field(v, "type") === "review/upsert")
          .at(-1);
        return field(
          field(field(field(last, "entry"), "pull"), "waitingOn"),
          "kind",
        );
      };
      const before = lastKind();
      // As issues-http's comment route: the comment (its event translated then), then the refresh.
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Which other dialects?", mentions: [] },
        PullsOps.turnAt(access, n, T0 + 5),
      );
      PullsOps.refreshWaiting(access, n);
      return { before, after: lastKind() };
    });
    expect(out.before).toBe("reviewers");
    expect(out.after).toBe("author");
  });

  it("says how many teams it waits on too, and not once it's the author's move", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = open(access).number;
      const repo = RepoSql.select(sql);
      if (repo === undefined) throw new Error("no repository row");
      const dest = "tenant:" + String(repo.tenantId);
      const last = () =>
        ReplicationOps.pending(access.context)
          .filter((r) => r.dest === dest)
          .map(
            (r) =>
              JSON.parse(r.event) as {
                readonly type: string;
                readonly entry?: Reviews.Entry;
              },
          )
          .filter((v) => v.type === "review/upsert")
          .at(-1)?.entry?.pull?.waitingOn;
      const teams = (mode: "add" | "remove", ids: number[]) => {
        PullsOps.requestReviewers(
          access,
          owner,
          { number: n, accounts: [], teams: ids, mode },
          T0 + 1,
        );
        return last();
      };
      const asked = teams("add", [31, 32]);
      const one = teams("remove", [31]);
      IssuesOps.commentOn(
        access,
        owner,
        { number: n, body: "Which other dialects?", mentions: [] },
        PullsOps.turnAt(access, n, T0 + 5),
      );
      PullsOps.refreshWaiting(access, n);
      return { asked, one, turned: last() };
    });
    expect(out.asked).toEqual({ kind: "reviewers", accounts: [], teams: 2 });
    expect(out.one).toEqual({ kind: "reviewers", accounts: [], teams: 1 });
    expect(out.turned?.kind).toBe("author");
    expect(out.turned).not.toHaveProperty("teams");
  });
});

describe("pulls: the sweep", () => {
  it("purges a review comment only once its reactions are gone, a few at a time", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const { number } = open(access);
      sql.exec(
        "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, " +
          "original_commit_oid, original_line, created_at, deleted_at) VALUES (900, ?, ?, 'owner', 'x', 'a', 'RIGHT', ?, ?, 1, ?, ?)",
        number,
        OWNER,
        A,
        A,
        T0,
        T0,
      );
      for (const kind of ["review-comment", "issue-comment"])
        for (let i = 0; i < 5; i++)
          sql.exec(
            "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) VALUES (?, 900, ?, '+1', ?)",
            kind,
            100 + i,
            T0,
          );
      const count = (query: string): number =>
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + query).one().n;
      const step = (): unknown[] => [
        PullsSql.purgeReviewComments(sql, T0 + 1, 100, 2),
        count("reactions WHERE subject_kind = 'review-comment'"),
        count("review_comments"),
      ];
      return {
        steps: [step(), step(), step()],
        others: count("reactions WHERE subject_kind = 'issue-comment'"),
      };
    });
    expect(out.steps).toEqual([
      [true, 3, 1],
      [true, 1, 1],
      [false, 0, 0],
    ]);
    expect(out.others).toBe(5);
  });
});

describe("pulls: a list by number, with each pull's status", () => {
  /** `sql`, its cursors kept, so the rows they read can be summed. */
  const counted = (
    sql: SqlStorage,
  ): { sql: SqlStorage; rows: () => number } => {
    const cursors: { readonly rowsRead: number }[] = [];
    return {
      sql: new Proxy(sql, {
        get(target, key) {
          if (key !== "exec")
            return Reflect.get(target, key, target) as unknown;
          return (query: string, ...values: unknown[]) => {
            const cursor = target.exec(query, ...values);
            cursors.push(cursor);
            return cursor;
          };
        },
      }),
      rows: () => cursors.reduce((n, c) => n + c.rowsRead, 0),
    };
  };
  const statusOf = (access: Repo.ContextAccess, numbers: readonly number[]) => {
    const meter = counted(access.context.sql);
    const on = {
      ...access,
      context: { ...access.context, sql: meter.sql },
    };
    const page = PullsSql.list(
      meter.sql,
      1001,
      { numbers, state: "all", status: true },
      30,
    );
    const status = MergeOps.listedStatus(on, page.items, true, ALL_WRITE);
    return { page, status, rows: meter.rows() };
  };

  it("answers those pulls alone, and reads the same rows whatever else is there", async () => {
    const out = await withCollab((access) => {
      const first = open(access, "one");
      const second = open(access, "two", true);
      const before = statusOf(access, [first.number, second.number]);
      for (let i = 0; i < 40; i++) open(access, "more-" + String(i));
      const after = statusOf(access, [first.number, second.number]);
      return { first, second, before, after };
    });
    expect(out.after.page.items.map((p) => p.number)).toEqual([
      out.second.number,
      out.first.number,
    ]);
    expect(out.after.page.counts).toEqual({ open: 2, closed: 0 });
    expect(
      out.after.status.map((s) => [s.mergeableState, s.decision, s.rule]),
    ).toEqual([
      ["draft", null, null],
      ["unknown", null, null],
    ]);
    expect(out.after.status[0]).toMatchObject({
      autoMerge: null,
      rollup: { checkRunsTotal: 0, statusesTotal: 0, checks: [], next: null },
      verdicts: { items: [], total: 0 },
    });
    expect(out.after.rows).toBe(out.before.rows);
    // About what one pull costs, twice: the budget beside the read it holds.
    expect(out.after.rows).toBeLessThanOrEqual(MAX_STATUS_ROWS * 2);
  });

  it("reads the same rows for a page however many there are, one more for each skipped, and counts pulls alone", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const list = (query: Pulls.Query, skip = 0) => {
        const meter = counted(sql);
        const page = PullsSql.list(meter.sql, 1001, query, 2, skip);
        return { page, rows: meter.rows() };
      };
      const add = (n: number, name: string): number[] =>
        Array.from({ length: n }, (_, i) => open(access, name + String(i))).map(
          (p) => p.number,
        );
      IssuesOps.openIssue(
        access,
        owner,
        { create: { title: "An issue" }, mentions: [] },
        T0,
      );
      const early = add(4, "early-");
      const all: Pulls.Query = { state: "all" };
      const few = list(all);
      add(40, "late-");
      const many = list(all);
      const deep = list(all, 20);
      const openFew = list({});
      for (const number of early)
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state: "closed" }, mentions: [] },
          T0 + 1,
        );
      return { few, many, deep, openFew, closed: list(all) };
    });
    expect(out.many.rows).toBe(out.few.rows);
    expect(out.deep.rows).toBe(out.many.rows + 20);
    expect(out.many.page.counts).toEqual({ open: 44, closed: 0 });
    expect(out.closed.page.counts).toEqual({ open: 40, closed: 4 });
    expect(out.openFew.page.items.map((p) => p.number)).toEqual(
      out.many.page.items.map((p) => p.number),
    );
    expect(out.deep.page.items[0]?.number).toBe(
      (out.many.page.items[0]?.number ?? 0) - 20,
    );
  });

  it("reads the same rows for the open ones, however many are closed", async () => {
    const [alone, among] = await withCollab((access) => {
      const { sql } = access.context;
      const rows = (): number => {
        const meter = counted(sql);
        PullsSql.list(meter.sql, 1001, {}, 30);
        return meter.rows();
      };
      open(access, "stays open");
      const seen: number[] = [];
      for (let i = 0; i < 41; i++) {
        // Beside one closed already: where the open ones end, the index has a row to stop at.
        if (i === 1) seen.push(rows());
        const { number } = open(access, "c" + String(i));
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state: "closed" }, mentions: [] },
          T0 + 1,
        );
      }
      seen.push(rows());
      return seen;
    });
    expect(among).toBe(alone);
  });

  it("says what the reviews come to where the base's rule requires one", async () => {
    const out = await withCollab((access) => {
      const pull = open(access);
      Rules.put(access.context.sql, "main", Protection.MIGRATED, OWNER, T0);
      const before = MergeOps.standing(access, pull.number, ALL_WRITE);
      PullsOps.submitReview(
        access,
        acting(OTHER, "write"),
        pull.number,
        { event: "APPROVE" },
        T0 + 1,
      );
      return {
        before,
        after: MergeOps.standing(access, pull.number, ALL_WRITE),
      };
    });
    expect(out.before).toMatchObject({
      decision: "review_required",
      rule: { strict: false, approvals: 1 },
    });
    expect(out.after.decision).toBe("approved");
  });
});

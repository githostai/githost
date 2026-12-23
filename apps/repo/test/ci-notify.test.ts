// A finished run's notifications (ci-jobs-ops.ts finishedTell, notify-record.ts recordRun): one that
// failed tells only whoever triggered it, though they're its actor, as ci_activity, titled as GitHub
// titles it, on one line for its workflow and branch or pull request; one that passed, nobody, but it puts
// that line right for whoever its failures told (githost#730). One held for approval (recordRun's `asks`) tells the people who
// administer the repository, and its approval takes that back.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as Events from "../src/events/events.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Notify from "../src/notify/notify.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import * as SlotsOps from "../src/inbox/slots/slots-ops.ts";
import { recorded } from "../src/repo/acting.ts";
import { actBy } from "./fixtures/acts.ts";
import {
  A,
  B,
  OWNER,
  person,
  type World,
  ZERO,
  drive,
  ends,
  forkPull,
  jobsNow,
  pushed,
  runNow,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

const C = "c".repeat(40);

/** What the run's last event of `type` delivers, recorded into a fake outbox. */
const deliveries = (w: World, type: Events.Type) =>
  withAccess(w, (access) => {
    const event = EventsSql.selectAfter(access.context.sql, 0, 1000).findLast(
      (e) => e.type === type,
    );
    if (event === undefined) throw new Error("no " + type);
    const puts: { dest: string; item: Notify.DeliveryItem }[] = [];
    NotifyRecord.record(access.context, event, {
      put: (dest, item) => {
        if (item.type === "inbox/delivery") puts.push({ dest, item });
      },
    });
    return puts;
  });

const completedDeliveries = (w: World) => deliveries(w, "runs.completed");

/** A push to main whose one job ends with `conclusion`. */
async function finished(conclusion: string): Promise<World> {
  const w = await world();
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  const [job] = Object.values(await jobsNow(w));
  if (job === undefined) throw new Error("no job started");
  await ends(w, job.id, conclusion);
  await drive(w);
  return w;
}

describe("a finished run's notifications", () => {
  it("tell whoever started a failed run, as ci_activity, with the run as the subject", async () => {
    const w = await finished("failure");
    const puts = await completedDeliveries(w);
    expect(puts.map((p) => [p.dest, p.item.delivery.reason])).toEqual([
      ["inbox:" + String(OWNER), "ci_activity"],
    ]);
    expect(puts[0]?.item.delivery).toMatchObject({
      subject: {
        type: "CheckSuite",
        title: expect.stringMatching(
          / workflow run failed for main branch$/,
        ) as string,
        url: expect.stringMatching(
          /^\/repos\/\d+\/actions\/runs\/\d+$/,
        ) as string,
      },
      actor: { accountId: OWNER },
      look: false,
    });
  });

  it("say that workflows didn't start, where none did, and not that a build failed", async () => {
    const w = await world();
    w.files = null;
    await pushed(w, "refs/heads/main", ZERO, A);
    const t0 = Date.now();
    for (const at of [0, 7 * 3600_000]) await step(w, t0 + at);
    const [put, ...rest] = await completedDeliveries(w);
    expect(rest).toEqual([]);
    expect(put?.item.delivery.subject.title).toBe(
      "Workflows didn't start for main",
    );
    expect(await runNow(w)).toMatchObject({ workflowName: "Workflows" });
  });

  it("tell nobody of a run that passed", async () => {
    const w = await finished("success");
    expect(await completedDeliveries(w)).toEqual([]);
  });

  it("keep a workflow's failures on a branch on one line, which its next pass puts right (githost#730)", async () => {
    const w = await finished("failure");
    const first = await completedDeliveries(w);
    /** A push to main from `old` to `now` whose one job ends with `conclusion`. */
    const next = async (old: string, now: string, conclusion: string) => {
      await pushed(w, "refs/heads/main", old, now);
      await drive(w);
      const [job] = Object.values(await jobsNow(w));
      if (job === undefined) throw new Error("no job started");
      await ends(w, job.id, conclusion);
      await drive(w);
      return completedDeliveries(w);
    };
    const second = await next(A, B, "failure");
    const keys = [...first, ...second].map((p) =>
      SlotsOps.keyOf(p.item.delivery),
    );
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    // The newer failure's line opens on its own run.
    expect(second[0]?.item.delivery.subject.url).not.toBe(
      first[0]?.item.delivery.subject.url,
    );
    const passed = await next(B, C, "success");
    expect(passed.map((p) => p.dest)).toEqual(["inbox:" + String(OWNER)]);
    const [put] = passed;
    expect(put?.item.delivery).toMatchObject({
      reason: "ci_activity",
      quiet: true,
      look: false,
    });
    if (put === undefined) throw new Error("nothing put right");
    expect(SlotsOps.keyOf(put.item.delivery)).toBe(keys[0]);
    // Its next pass has nothing left to put right.
    expect(await next(C, A, "success")).toEqual([]);
  });

  /** A push to main from `old` to `now`, its one job left running: the job. */
  const going = async (w: World, old: string, now: string) => {
    await pushed(w, "refs/heads/main", old, now);
    await drive(w);
    const [job] = Object.values(await jobsNow(w));
    if (job === undefined) throw new Error("no job started");
    return job.id;
  };

  it("put nothing right by an older run's pass once a newer one failed (githost#730)", async () => {
    const w = await world();
    const older = await going(w, ZERO, A);
    const newer = await going(w, A, B);
    await ends(w, newer, "failure");
    await ends(w, older, "success");
    expect(await completedDeliveries(w)).toEqual([]);
    // The newer failure still stands, and the next pass puts it right.
    await ends(w, await going(w, B, C), "success");
    expect(await completedDeliveries(w)).toHaveLength(1);
  });

  it("put right an older run's failure that came after a newer one's pass (githost#730)", async () => {
    const w = await world();
    const older = await going(w, ZERO, A);
    const newer = await going(w, A, B);
    await ends(w, newer, "success");
    await ends(w, older, "failure");
    await ends(w, await going(w, B, C), "success");
    expect(await completedDeliveries(w)).toHaveLength(1);
  });

  it("keep a pull request's line apart from a branch of the same name (githost#730)", async () => {
    const w = await finished("failure");
    const [onBranch] = await completedDeliveries(w);
    await runInDurableObject(w.stub, (_i, state: DurableObjectState) =>
      state.storage.sql.exec("UPDATE ci_runs SET pulls = '[1]'"),
    );
    // The pull request's run failed; a pass on the branch itself says nothing of it.
    await ends(w, await going(w, A, B), "success");
    expect(onBranch).toBeDefined();
    expect(await completedDeliveries(w)).toEqual([]);
  });
});

describe("a run held for approval", () => {
  const APPROVAL = "approval:.github/workflows/ci.yml";

  it("tells who administers the repository, and its approval takes it back, its approver having seen it", async () => {
    const w = await world();
    const stranger = { accountId: 77, ownerId: null };
    w.roles.set(stranger.accountId, null);
    await forkPull(w, stranger);
    const { runId } = await runNow(w);
    const subject = {
      type: "PullRequest",
      number: 1,
      title: "Fix from a fork",
      url: "/repos/" + String(w.repoId) + "/pulls/1",
    };
    const asked = await deliveries(w, "runs.requested");
    // The title is read from the pull request: no event keeps it (githost#551).
    expect(
      await withAccess(w, (a) =>
        EventsSql.selectAfter(a.context.sql, 0, 200).filter((e) =>
          JSON.stringify(e.payload).includes(subject.title),
        ),
      ),
    ).toEqual([]);
    expect(asked.map((p) => [p.dest, p.item.delivery.reason])).toEqual([
      ["inbox:" + String(OWNER), "approval_requested"],
    ]);
    expect(asked[0]?.item.delivery).toMatchObject({
      subject,
      look: false,
      state: { now: { [APPROVAL]: B }, was: { [APPROVAL]: "" } },
    });
    await withAccess(w, (a) =>
      CiControlOps.approve(
        a,
        recorded({
          actor: person,
          role: "write",
          relation: "owner",
          act: actBy(person),
        }),
        runId,
        Date.now(),
      ),
    );
    const given = await deliveries(w, "runs.approved");
    expect(given.map((p) => p.dest)).toEqual(["inbox:" + String(OWNER)]);
    expect(given[0]?.item.delivery).toMatchObject({
      subject,
      reason: null,
      look: true,
      state: { now: { [APPROVAL]: "" }, was: { [APPROVAL]: B } },
    });
  });

  it("stops waiting when its pull request closes, for whoever was asked and told nothing else", async () => {
    const w = await world();
    const stranger = { accountId: 77, ownerId: null };
    w.roles.set(stranger.accountId, null);
    await forkPull(w, stranger);
    await withAccess(w, (a) => {
      const row = IssuesSql.selectRow(a.context.sql, 1);
      if (row === undefined) throw new Error("no pull request");
      a.context.storage.transactionSync(() =>
        IssuesOps.setState(
          a,
          recorded({
            actor: stranger,
            role: null,
            relation: "none",
            act: actBy(stranger),
          }),
          row,
          { state: "closed", stateReason: null },
          Date.now(),
        ),
      );
    });
    const told = (await deliveries(w, "pulls.closed")).filter(
      (p) => p.dest === "inbox:" + String(OWNER),
    );
    expect(told.map((p) => p.item.delivery)).toMatchObject([
      {
        subject: { type: "PullRequest", number: 1 },
        reason: "approval_requested",
        state: { now: { [APPROVAL]: "" }, was: { [APPROVAL]: B } },
      },
    ]);
    expect(Object.keys(told[0]?.item.delivery.state?.now ?? {})).toEqual([
      APPROVAL,
    ]);
  });

  it("that waits for no one tells nobody", async () => {
    const w = await finished("success");
    expect(await deliveries(w, "runs.requested")).toEqual([]);
  });
});

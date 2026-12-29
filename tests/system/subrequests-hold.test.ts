// How the count holds a request that ran beside an alarm (#74): within one Durable Object, workerd
// parents an alarm's calls under a request the object took meanwhile, so a request's calls that
// start during an alarm are shared. No serve: invocations as the trace would give them.
import { deepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { GIT_OBJECT_ROUTES } from "../../apps/repo/src/git/git-table.ts";
import * as MergeQueueOps from "../../apps/repo/src/merge-queue/queue-land.ts";
import * as Repo from "../../apps/repo/src/routes.ts";
import { type Invocation, holdCount } from "./subrequests.ts";

/** The repo's alarm budget, as the count holds a repo alarm to it. */
const ALARM = Math.max(...Object.values(Repo.ALARM_BUDGETS));

function alarm(
  start: number,
  end: number,
  calls: number,
  worker = "githost-repo",
): Invocation {
  return invocation(worker, "alarm", null, start, end, calls);
}

/** A report of a pack job: `POST /packs/jobs/:job_id`, whose bound is 0. */
function report(start: number, end: number, at: readonly number[]): Invocation {
  return invocation(
    "githost-repo",
    "POST",
    "https://repo/packs/jobs/j1",
    start,
    end,
    at.length,
    at,
  );
}

function invocation(
  worker: string,
  name: string,
  url: string | null,
  start: number,
  end: number,
  n: number,
  at: readonly number[] = Array.from({ length: n }, (_, i) => start + i),
  trace = "t1",
): Invocation {
  const calls = at.map(() => "durable_object_subrequest");
  return {
    worker,
    name,
    url,
    trace,
    spans: calls.length,
    subrequests: calls.length,
    calls,
    callsAt: at,
    start,
    end,
  };
}

const overOf = (invs: Invocation[]): Invocation[] =>
  holdCount(invs).over.map((e) => e.invocation);

void describe("a request beside an alarm", () => {
  void it("isn't held to the calls an alarm made while it ran", () => {
    // sys-battery's case: a report that makes none, six calls of the alarm's parented under it.
    const r = report(10, 50, [11, 12, 20, 30, 40, 41]);
    deepStrictEqual(overOf([alarm(5, 60, 3), r]), []);
  });

  void it("is held to its bound on the calls no alarm was running for", () => {
    const r = report(10, 80, [70]);
    deepStrictEqual(overOf([alarm(5, 60, 3), r]), [r]);
  });

  void it("is over, with the alarm, when the two together make more than both may", () => {
    // Whichever of them made the shared calls, the pair made more than its bounds sum to.
    const r = report(10, 50, [11, 12]);
    const a = alarm(5, 60, ALARM);
    const { over } = holdCount([a, r]);
    deepStrictEqual(
      over.map((e) => e.invocation),
      [r],
    );
    deepStrictEqual(
      over.map((e) => [e.counted, e.bound]),
      [[ALARM + 2, ALARM]],
    );
  });

  void it("reports a request it shared, even one within its bounds", () => {
    const r = report(10, 50, [11, 20]);
    const { shared, over } = holdCount([alarm(5, 60, 3), r]);
    deepStrictEqual(over, []);
    deepStrictEqual(
      shared.map((h) => [h.invocation, h.own, h.bound, h.counted, h.alarms]),
      [[r, 0, 0, 5, 1]],
    );
  });

  void it("shares nothing with another Worker's alarm", () => {
    const r = report(10, 50, [20]);
    deepStrictEqual(overOf([alarm(5, 60, 0, "githost-auth"), r]), [r]);
  });

  void it("shares nothing with an alarm that ran before or after it", () => {
    const r = report(10, 50, [20]);
    deepStrictEqual(overOf([alarm(0, 5, 0), alarm(55, 60, 0), r]), [r]);
  });

  void it("holds the merge queue's landing of five entries in one step within the alarm's budget", () => {
    // merge-queue/land: MergePath's prepare for each of MAX_LAND_TOGETHER entries landing together.
    const a = alarm(5, 60, MergeQueueOps.LAND_SUBREQUESTS);
    deepStrictEqual(MergeQueueOps.MAX_LAND_TOGETHER, 5);
    deepStrictEqual(overOf([a]), []);
  });

  void it("holds an alarm to its own budget alone", () => {
    const a = alarm(5, 60, ALARM + 1);
    deepStrictEqual(overOf([a, report(10, 50, [])]), [a]);
  });
});

void describe("a queued message", () => {
  const ran = (
    at: readonly number[],
    messages: Invocation["messages"],
  ): Invocation => ({
    ...alarm(0, 100, 0),
    callsAt: at,
    subrequests: at.length,
    messages,
  });

  void it("is held to its own cost, though the alarm is within its budget", () => {
    const a = ran([11, 12, 13], [{ type: "x/y", from: 10, to: 20, cost: 2 }]);
    deepStrictEqual(
      holdCount([a]).over.map((e) => [e.invocation, e.bound]),
      [[a, 2]],
    );
  });

  void it("isn't held to the calls of the one before or after it", () => {
    const a = ran(
      [10, 11, 20, 21],
      [
        { type: "x/y", from: 10, to: 20, cost: 2 },
        { type: "x/z", from: 20, to: 30, cost: 2 },
      ],
    );
    deepStrictEqual(overOf([a]), []);
  });

  void it("isn't held to a call the one before it made in the ms it ended", () => {
    const a = ran(
      [20, 22],
      [
        { type: "x/y", from: 15, to: 20, cost: 1 },
        { type: "x/z", from: 20, to: 30, cost: 1 },
      ],
    );
    deepStrictEqual(overOf([a]), []);
  });

  void it("holds messages that share a ms to what they may make between them", () => {
    const messages = [
      { type: "x/y", from: 100, to: 100, cost: 1 },
      { type: "x/z", from: 100, to: 103, cost: 1 },
    ];
    const [within, past] = [
      ran([100, 100], messages),
      ran([100, 100, 100], messages),
    ];
    deepStrictEqual(overOf([within]), []);
    deepStrictEqual(
      holdCount([past]).over.map((e) => [e.invocation, e.bound]),
      [[past, 1]],
    );
  });

  void it("is over where the ones beside it have no room for the call either", () => {
    const a = ran(
      [17, 20, 22],
      [
        { type: "x/y", from: 15, to: 20, cost: 1 },
        { type: "x/z", from: 20, to: 30, cost: 1 },
      ],
    );
    deepStrictEqual(
      holdCount([a]).over.map((e) => [e.invocation, e.bound]),
      [[a, 1]],
    );
  });
});

/** One of an Account's reads that ask its organization's Tenant once: `GET /runners` or `GET /claude`. */
function read(
  path: string,
  start: number,
  end: number,
  calls: number,
  trace = "t1",
): Invocation {
  return invocation(
    "githost-auth",
    "GET",
    `https://account.local${path}`,
    start,
    end,
    calls,
    undefined,
    trace,
  );
}

void describe("two requests one object serves at once", () => {
  void it("are held together when the trace puts one's call under the other", () => {
    const both = [read("/runners", 10, 50, 2), read("/claude", 11, 49, 0)];
    const { over, shared } = holdCount(both);
    deepStrictEqual(over, []);
    deepStrictEqual(
      shared.map((h) => [h.invocation, h.counted, h.requests]),
      [[both[0], 2, 1]],
    );
  });

  void it("are over when together they make more than both may", () => {
    const r = read("/runners", 10, 50, 4);
    deepStrictEqual(overOf([r, read("/claude", 11, 49, 0)]), [r]);
  });

  void it("are held together in two traces, as two people's pushes to one repository are", () => {
    const start = (n: number, trace: string): Invocation =>
      invocation(
        "githost-repo",
        "POST",
        "https://repo/git/receive/start",
        10,
        50,
        n,
        undefined,
        trace,
      );
    const each = GIT_OBJECT_ROUTES.find(
      (r) => r.path === "/git/receive/start",
    )?.subrequests;
    ok(each !== undefined);
    deepStrictEqual(overOf([start(2 * each, "t1"), start(0, "t2")]), []);
    const more = start(2 * each + 1, "t1");
    deepStrictEqual(overOf([more, start(0, "t2")]), [more]);
  });

  void it("share nothing with one that ran before, or one with spans of its own", () => {
    const r = read("/runners", 10, 50, 2);
    deepStrictEqual(overOf([r, read("/claude", 1, 9, 0)]), [r]);
    deepStrictEqual(overOf([r, read("/claude", 11, 49, 1)]), [r]);
  });
});

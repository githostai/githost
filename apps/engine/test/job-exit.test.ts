// A job whose Container ended under it (job-exit.ts): why, from the exit, and the report that ends it
// failed in the form repo takes from a runner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Heard,
  type Unsaid,
  UNSAID_MS,
  exitWhy,
  lostHeard,
  lostReport,
  tellLost,
} from "../src/job-exit.ts";

void describe("exitWhy", () => {
  void it("names out of memory for SIGKILL, a stop for SIGTERM, and the code otherwise", () => {
    assert.match(
      exitWhy(137, undefined, "standard-2"),
      /exit 137, SIGKILL\): most often out of memory/,
    );
    assert.match(
      exitWhy(137, undefined, "standard-2"),
      /standard-4\] gives a job 12 GiB/,
    );
    assert.doesNotMatch(exitWhy(137, undefined, "standard-4"), /runs-on/);
    assert.match(exitWhy(143, undefined, "standard-2"), /exit 143, SIGTERM/);
    assert.match(
      exitWhy(0, undefined, "standard-2"),
      /without reporting the job's end \(exit 0\)/,
    );
    assert.match(exitWhy(2, undefined, "standard-2"), /its runner exited 2\./);
    assert.match(
      exitWhy(undefined, "Container crashed", "standard-2"),
      /it ended \(Container crashed\)/,
    );
    for (const why of [
      exitWhy(137, undefined, "standard-2"),
      exitWhy(undefined, undefined, "standard-2"),
    ])
      assert.match(
        why,
        /^The job's machine stopped before the job ended: .*Re-run it to try again\.$/,
      );
  });
});

void describe("lostReport", () => {
  void it("ends the job failed, its cause the table's, with why as a failure annotation repo accepts, and says nothing of its steps", () => {
    const r = lostReport("why", 5);
    assert.deepEqual(r, {
      status: "completed",
      conclusion: "failure",
      cause: "machine-lost",
      completedAt: 5,
      annotations: [
        {
          path: ".github",
          startLine: 1,
          endLine: 1,
          level: "failure",
          title: "The job's machine stopped",
          message: "why",
        },
      ],
    });
    assert.equal("steps" in r, false);
  });
});

void describe("lostHeard", () => {
  void it("takes repo's refusal of a job that isn't running as one already over, and only that", () => {
    assert.equal(lostHeard(200, ""), "said");
    assert.equal(
      lostHeard(403, '{"message":"job 2980 isn\'t running"}'),
      "over",
    );
    // The claims refused, or anything else: the end really went unsaid.
    assert.equal(
      lostHeard(403, '{"message":"These claims are for another job"}'),
      "unsaid",
    );
    assert.equal(lostHeard(503, "job 2980 isn't running"), "unsaid");
  });
});

void describe("tellLost", () => {
  /** A job's object whose alarm fires until it's over: what was said, and when, from the end. */
  async function told(
    answer: (tries: number) => Heard,
    stopped: (tries: number) => boolean = () => false,
  ): Promise<{ at: number[]; why: Set<string>; done: number }> {
    let [now, alarm, done, over] = [0, 0, 0, false];
    let was: Unsaid | undefined;
    const at: number[] = [];
    const why = new Set<string>();
    const run = (): Promise<void> =>
      tellLost(was?.why ?? "out of memory", {
        unsaid: () => (over ? undefined : { was }),
        keep: (unsaid, next) => {
          [was, alarm] = [unsaid, next];
          return Promise.resolve();
        },
        say: (unsaid) => {
          // Kept before it's said, with an alarm set past this try.
          assert.deepEqual(was, unsaid);
          assert.ok(alarm > now);
          at.push(now);
          why.add(unsaid.why);
          over = stopped(at.length);
          return Promise.resolve(answer(at.length));
        },
        done: () => {
          done++;
          over = true;
          return Promise.resolve();
        },
        now: () => now,
      });
    await run();
    while (!over) {
      now = alarm;
      await run();
    }
    return { at, why, done };
  }

  void it("says a machine's end again until githost has it, waiting longer each time", async () => {
    const r = await told((tries) => (tries < 4 ? "unsaid" : "said"));
    assert.deepEqual(r.at, [0, 5_000, 15_000, 35_000]);
    assert.deepEqual([...r.why], ["out of memory"]);
    assert.equal(r.done, 1);
  });

  void it("says it once when githost takes it, or the job is over already", async () => {
    assert.deepEqual((await told(() => "said")).at, [0]);
    assert.deepEqual((await told(() => "over")).at, [0]);
  });

  void it("gives up once repo has, and stops when the job is stopped meanwhile", async () => {
    const r = await told(() => "unsaid");
    assert.ok((r.at.at(-1) ?? 0) <= UNSAID_MS);
    assert.ok((r.at.at(-1) ?? 0) > UNSAID_MS - 60_000);
    assert.equal(r.done, 1);
    const s = await told(
      () => "unsaid",
      (tries) => tries === 2,
    );
    assert.equal(s.at.length, 2);
    assert.equal(s.done, 0);
  });
});

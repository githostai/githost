// What a CI job says when its Container ends under it (job-domain.ts `watch`): apart from the Durable
// Object so a test can read it.
import type * as Plan from "./plan.ts";

/**
 * Why a job's Container ended, from its exit: what a person can act on, and the code itself, so a
 * pattern shows across jobs. 137 is SIGKILL, which is what the kernel's out-of-memory killer and a
 * forced stop both send; 143 is SIGTERM, a stop asked of it. A job on the largest size, `size`, isn't
 * told to ask for it.
 */
function exitWhy(
  code: number | undefined,
  message: string | undefined,
  size: Plan.Instance,
): string {
  const head = "The job's machine stopped before the job ended";
  const said =
    code === 137
      ? "it was killed (exit 137, SIGKILL): most often out of memory. " +
        (size === "standard-4"
          ? "It had 12 GiB, the most a job can have"
          : "runs-on: [githost, standard-4] gives a job 12 GiB, the most there is")
      : code === 143
        ? "it was asked to stop (exit 143, SIGTERM)"
        : code === 0
          ? "its runner exited without reporting the job's end (exit 0)"
          : code !== undefined
            ? "its runner exited " + String(code)
            : "it ended (" + (message ?? "no reason given") + ")";
  return head + ": " + said + ". Re-run it to try again.";
}

/**
 * The report that ends a job whose Container ended under it: failed, with the cause a job that went
 * silent has (the same thing, known at once) and why, which repo puts on its check run. It says nothing
 * of the steps: repo ends the one that was running.
 */
function lostReport(why: string, now: number): Record<string, unknown> {
  return {
    status: "completed",
    conclusion: "failure",
    cause: "machine-lost",
    completedAt: now,
    annotations: [
      {
        path: ".github",
        startLine: 1,
        endLine: 1,
        level: "failure",
        title: "The job's machine stopped",
        message: why,
      },
    ],
  };
}

/** What came of saying it: githost took it, the job was over already, or githost hasn't got it. */
type Heard = "said" | "over" | "unsaid";

/**
 * What githost's answer to the lost report means. A job's own runner exits as soon as it has reported
 * the job's end, often before repo's stop reaches the job's object, so the Container's end is often
 * no loss at all: repo refuses the report (403, "isn't running") because the job is already over, with
 * the conclusion its runner gave it. Only a report githost took is a job that lost its machine.
 */
function lostHeard(status: number, text: string): Heard {
  if (status >= 200 && status < 300) return "said";
  return status === 403 && text.includes("isn't running") ? "over" : "unsaid";
}

/** A job whose machine ended and whose end githost hasn't taken yet: why, since when, and how often it was said. */
interface Unsaid {
  readonly why: string;
  readonly since: number;
  readonly tries: number;
}

/**
 * How long a job's end is said again: by then repo has given up on the job itself (ci-pump-ops.ts
 * SILENT_MS), having heard nothing for as long.
 */
const UNSAID_MS = 15 * 60_000;
const FIRST_WAIT_MS = 5_000;
const LONGEST_WAIT_MS = 60_000;
/** When it's said again if this try was never seen to end: twice what job-domain.ts gives a call (SEND_MS). */
const RESTARTED_MS = 2 * 60_000;

/** When to say it again, after the try that just failed; undefined once it's no use. */
function sayAgainAt(unsaid: Unsaid, now: number): number | undefined {
  const at =
    now +
    Math.min(
      LONGEST_WAIT_MS,
      FIRST_WAIT_MS * 2 ** Math.max(0, unsaid.tries - 1),
    );
  return at - unsaid.since <= UNSAID_MS ? at : undefined;
}

/** A job's object, as `tellLost` needs it. */
interface LostJob {
  /** The end as it's kept (`was`: none before the first try); undefined once the job is over here. */
  readonly unsaid: () => { readonly was: Unsaid | undefined } | undefined;
  /** Keep it, and wake to say it again at `at`. */
  readonly keep: (unsaid: Unsaid, at: number) => Promise<void>;
  readonly say: (unsaid: Unsaid) => Promise<Heard>;
  /** The job is over here: nothing is left to say. */
  readonly done: () => Promise<void>;
  readonly now: () => number;
}

/**
 * Say a lost job's end, from its machine's end and again from each alarm, until githost has it or it's no
 * use. It's kept before it's said, with an alarm past the longest a try takes, so an object that restarts
 * on the way says it again.
 */
async function tellLost(why: string, job: LostJob): Promise<void> {
  const kept = job.unsaid();
  if (kept === undefined) return;
  const unsaid: Unsaid = {
    why,
    since: kept.was?.since ?? job.now(),
    tries: (kept.was?.tries ?? 0) + 1,
  };
  await job.keep(unsaid, job.now() + RESTARTED_MS);
  const heard = await job.say(unsaid);
  // repo's stop may have come while it was said.
  if (job.unsaid() === undefined) return;
  const at = heard === "unsaid" ? sayAgainAt(unsaid, job.now()) : undefined;
  if (at === undefined) await job.done();
  else await job.keep(unsaid, at);
}

export type { Heard, Unsaid };
export { UNSAID_MS, exitWhy, lostHeard, lostReport, tellLost };

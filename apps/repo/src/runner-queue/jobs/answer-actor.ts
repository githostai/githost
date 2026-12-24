// The jobs aspect's message: `jobs/answer`, a remove job's or a key's answer told to the agent's Account.
//
// A remove (a folder in the agent's home, asked for by its owner or someone above it) moves no
// session, so nothing else tells anyone how it went. Its answer, or its failure (given up on,
// unanswered), is queued here as the job finishes and sent on githost-session-moved as
// `runner/removed`; Account tells whoever asked, and the agent. A saved key given to an agent whose machine runs
// (githost#757) is the same, as `runner/key`; Account tells the agent.
//
// - await ports.sendAnswer: one queue send.
//
// Must not be lost: whoever asked would never hear. A failed send is tried again with backoff.
import { failureLine } from "@githost/lib/failure-line";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as JobsSql from "./jobs-sql.ts";
import * as KeyThereActor from "./key-there-actor.ts";

interface AnswerMessage {
  readonly type: "jobs/answer";
  readonly answer: Inbound.RunnerRemovedMessage | Inbound.RunnerKeyMessage;
  readonly attempt: number;
}

const FIRST_MS = 5_000;
const MAX_MS = 10 * 60_000;

/** In the caller's transaction: a remove job finished with `result`. */
function queueAnswer(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  result: RunnerQueue.JobResult,
  now: number,
): void {
  const spec = JobsSql.stored(job).spec;
  QueueSql.enqueue<AnswerMessage>(
    context.sql,
    {
      type: "jobs/answer",
      attempt: 0,
      answer: {
        kind: "runner/removed",
        agentId: job.agentId,
        runner: context.entity.runnerId,
        job: job.id,
        by: spec.by_id ?? null,
        path: spec.path ?? "",
        ok: result.ok,
        bytes: result.ok ? (result.reclaimed?.bytes ?? 0) : null,
        saved: result.ok ? (result.saved ?? true) : null,
        why:
          (result.ok ? (result.why ?? result.save_failed) : result.error) ??
          null,
        at: now,
      },
    },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * In the caller's transaction: a key's job finished with `result`. An agent that didn't ask hears only of what changed:
 * not of one that was there already, nor of one its next start sets, which it may have had since its last. Whoever gave
 * it sees either way.
 */
function queueKeyAnswer(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  result: RunnerQueue.JobResult,
  now: number,
): void {
  const { key } = JobsSql.stored(job).spec;
  if (key === undefined) return;
  // Said nothing of: never up, never answered, or a githostd too old for these jobs.
  const notSet = result.ok
    ? null
    : (Inbound.keyNotSetOf(result.key) ?? "next-start");
  KeyThereActor.queue(context, key.id, job.agentId, notSet, now);
  if (!key.asked && (result.key === "already" || notSet === "next-start"))
    return;
  QueueSql.enqueue<AnswerMessage>(
    context.sql,
    {
      type: "jobs/answer",
      attempt: 0,
      answer: {
        kind: "runner/key",
        agentId: job.agentId,
        job: job.id,
        name: key.name,
        asked: key.asked,
        notSet,
        hosts: result.hosts ?? [],
      },
    },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

async function receiveAnswerMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: AnswerMessage,
): Promise<void> {
  const { context } = access;
  try {
    await context.ports.sendAnswer(message.answer);
  } catch (error) {
    console.error(
      failureLine(
        "runner " + context.entity.runnerId + ": telling a job's answer",
        error,
      ),
    );
    const now = Date.now();
    QueueSql.enqueue<AnswerMessage>(
      context.sql,
      { ...message, attempt: message.attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + Math.min(MAX_MS, FIRST_MS * 2 ** message.attempt),
        failing: true,
      },
    );
  }
}

const answerPolicies: Queue.Policies<AnswerMessage> = {
  "jobs/answer": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A remove moves no session: unsent, whoever asked never hears whether the folder went. Nor does a key: unsent, the agent that asked for it goes on without.",
    cost: 1,
    // A send that lands writes nothing; one that fails queues its successor (2 R, 2 W, measured
    // 2026-12-20: the row and its index), and a fifth more.
    rows: { read: 3, written: 3 },
  },
};

export type { AnswerMessage as Message };
export {
  answerPolicies as policies,
  queueAnswer,
  queueKeyAnswer,
  receiveAnswerMessage as receive,
};

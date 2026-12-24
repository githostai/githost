// The workflows aspect's message `workflows/name`: a repository whose workflows this computer runs is told what
// its owner calls it now (githost#928), since the repository's Actions settings name it. One message a repository,
// at most MAX_WORKFLOW_REPOS, so none waits for another. The name is read as it's sent: whichever lands last says
// the one it has.
//
// - await ports.tellName: one call to the repository's object. The computer may be renamed again meanwhile, which
//   queues its own messages.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as WorkflowsSql from "./workflows-sql.ts";

interface NameMessage {
  readonly type: "workflows/name";
  readonly repoId: number;
  readonly attempt: number;
}

const FIRST_MS = 5_000;
const MAX_MS = 10 * 60_000;
/** Tries at a repository that answers 404, over about 11 minutes: longer than a deploy takes to reach every object. */
const GONE_TRIES = 8;

/** Tell each repository it's offered to. In the caller's transaction. */
function queueAll(context: Ctx.Context, now: number): void {
  if (context.entity.revokedAt !== null) return;
  for (const { repoId } of WorkflowsSql.selectRepos(context.sql))
    QueueSql.enqueue<NameMessage>(
      context.sql,
      { type: "workflows/name", repoId, attempt: 0 },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

async function receiveNameMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: NameMessage,
): Promise<void> {
  const { context } = access;
  const { repoId, attempt } = message;
  // Taken off since: it has nothing here to name.
  if (WorkflowsSql.selectRepo(context.sql, repoId) === undefined) return;
  const { runnerId, ownerId, name } = context.entity;
  try {
    await context.ports.tellName(repoId, { runnerId, ownerId, name });
  } catch (error) {
    console.error(
      failureLine("runner " + runnerId + ": telling its name", error),
    );
    // The repository is gone. Or it's still on the last release, which has no such route, so it's asked again.
    if (
      error instanceof HttpError &&
      error.status === 404 &&
      attempt + 1 >= GONE_TRIES
    )
      return;
    QueueSql.enqueue<NameMessage>(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Math.min(MAX_MS, FIRST_MS * 2 ** attempt),
        failing: true,
      },
    );
  }
}

const namePolicies: Queue.Policies<NameMessage> = {
  "workflows/name": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "The repository keeps a copy of the computer's name and hears of a new one only here. Lost, whoever takes the computer off that repository is asked about a name its owner no longer uses.",
    cost: 1,
    // Its offer read; nothing written when it lands, its successor's row and index when it fails.
    rows: { read: 5, written: 3 },
  },
};

export type { NameMessage as Message };
export { namePolicies as policies, queueAll, receiveNameMessage as receive };

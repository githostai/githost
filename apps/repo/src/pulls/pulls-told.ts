// What somebody did on a pull request an agent opened, told to the agent's Account: merged it, or asked for changes
// there. Where that pull request is what shows the agent's goal done, it's its person's Done or Not yet (githost#1038),
// and a merge ends the agent's wait for a review. The Account judges all that: here it's only said, once, from the
// transaction that recorded it. Its commits brought by something else, such as another pull's merge, it's `landed`:
// nobody acted on this one, so that answers nothing.
import { isAgentId } from "@githost/directory/read";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";

/** pulls/told: one act on pull `number`, for the Account of the agent that opened it. */
interface PullsToldMessage {
  readonly type: "pulls/told";
  readonly what: Inbound.PullMessage["what"];
  readonly agentId: number;
  readonly by: number;
  readonly number: number;
  /** When they did, or turned on the auto-merge or entered the queue that merged it. */
  readonly at: number;
}

/** Say it, in this transaction, where an agent opened the pull request and somebody else acted: not githost's own. */
function tell(
  sql: Repo.Context["sql"],
  did: Omit<PullsToldMessage, "type">,
): void {
  if (!isAgentId(did.agentId) || did.by === did.agentId || did.by <= 0) return;
  QueueSql.enqueue<PullsToldMessage>(
    sql,
    { type: "pulls/told", ...did },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** pulls/told: at most 2 subrequests, the owner's login and the send. A failure throws, and is tried again. */
async function step(
  context: Repo.Context,
  { what, agentId, by, number, at }: PullsToldMessage,
): Promise<void> {
  const { ownerId, name, repoId } = context.entity;
  const owner = (await context.ports.directory.logins([ownerId])).get(ownerId);
  // Its owner's account is gone, and the repository with it.
  if (owner === undefined) return;
  const message: Inbound.PullMessage = {
    kind: "pull",
    what,
    agentId,
    by,
    repoId,
    repo: owner + "/" + name,
    number,
    at,
  };
  if (context.ports.told !== undefined) await context.ports.told.send(message);
  else await context.env.WakeQueue.send(message);
}

export type { PullsToldMessage as Message };
export { step, tell };

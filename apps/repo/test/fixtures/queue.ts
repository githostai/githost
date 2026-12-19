// What waits in an object's queue, whatever row it waits in: a write that sets several things off
// queues them in one (queue-sql.ts together).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Queue from "@githost/lib/queue";

/** Every message waiting, those in groups among them, in the order they were queued. */
function waitingIn(sql: SqlStorage): Queue.Message[] {
  return sql
    .exec<{ type: string; payload: string }>(
      "SELECT type, payload FROM actor_queue ORDER BY messageId",
    )
    .toArray()
    .flatMap(({ type, payload }) =>
      type === "queue/group"
        ? (
            JSON.parse(payload) as {
              readonly steps: readonly { readonly message: Queue.Message }[];
            }
          ).steps.map((s) => s.message)
        : [JSON.parse(payload) as Queue.Message],
    );
}

export { waitingIn };

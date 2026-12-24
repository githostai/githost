// repo's githost-stuck consumer (backend-queue): what's stuck in an agent's container's object, which the engine
// can't write itself (lib stuck-message.ts), put in the directory as every other object puts its own.
import { failureLine } from "@githost/lib/failure-line";
import type { D1Database, MessageBatch } from "@cloudflare/workers-types";
import { tellStuck } from "@githost/directory/stuck";
import { UNREAD_AGAIN_S } from "@githost/lib/queue-name";
import { STUCK_QUEUE, isStuckMessage } from "@githost/lib/stuck-message";

/** One batch: each message written, acked or tried again on its own. */
async function processBatch(
  env: { readonly directory: D1Database },
  batch: MessageBatch<unknown>,
): Promise<void> {
  for (const message of batch.messages) {
    const { body } = message;
    if (!isStuckMessage(body)) {
      console.error(`${STUCK_QUEUE}: a message this code can't read`);
      message.retry({ delaySeconds: UNREAD_AGAIN_S });
      continue;
    }
    try {
      await tellStuck(
        env.directory,
        // Nobody is shown whose a computer is, so its number isn't kept.
        { object: body.object, kind: "computers", number: 0 },
        body.steps,
        Date.now(),
      );
      message.ack();
    } catch (error) {
      console.error(failureLine(STUCK_QUEUE, error));
      message.retry({ delaySeconds: 60 });
    }
  }
}

export { processBatch };

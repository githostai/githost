// A queue's message that ends somebody's access and is stuck, told to the directory as an object's step is
// (lib queue-ops.ts, githost/githost#854). A message has no object, so it's known by its own words: their hash,
// which leaves out the `again` that githost-dead adds as it puts one back on its queue, so it's one message
// however often it's put back. A telling that fails is logged and let go: the next try says it again.
import { failureLine } from "@githost/lib/failure-line";
import { tellStuck } from "@githost/directory/stuck";
import type { Env } from "../cloudflare.ts";

/** What of it is stuck. */
export interface StuckMessage {
  /** The queue it's on. */
  readonly queue: string;
  readonly body: object;
  /** Its kind, as the page of what's stuck names it. */
  readonly kind: string;
  /** The account whose work it is. */
  readonly accountId: number;
}

/** It's said to be stuck this long past its next try, in case that's late. */
const COUNTS_MS = 3_600_000;

async function nameOf({ queue, body }: StuckMessage): Promise<string> {
  const words = Object.entries(body)
    .filter(([key]) => key !== "again")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([queue, words])),
  );
  return (
    "q" +
    Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")
  );
}

/** Say `message` is stuck: it has failed since `since`, and is tried again at `next`. `undefined`: no longer. One write. */
export async function tellStuckMessage(
  env: Pick<Env, "directory">,
  message: StuckMessage,
  stuck: { readonly since: number; readonly next: number } | undefined,
  now: number,
): Promise<void> {
  try {
    await tellStuck(
      env.directory,
      {
        object: await nameOf(message),
        kind: "account",
        number: message.accountId,
      },
      stuck === undefined
        ? []
        : [
            {
              type: "queue/" + message.kind,
              means: "access",
              since: stuck.since,
              until: stuck.next + COUNTS_MS,
            },
          ],
      now,
    );
  } catch (error) {
    console.error(
      failureLine(message.queue + ": what's stuck wasn't told", error),
    );
  }
}

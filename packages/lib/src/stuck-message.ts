// What an agent's container's object says is stuck in it, from the engine to repo on githost-stuck: the engine has no
// database, and repo writes it to the directory (githost/githost#854). It names the object by its own id, and not whose
// it is: a codespace is its person's own business.
import * as Queue from "./queue.ts";
import type { QueueStuck } from "./stuck-step.ts";

const STUCK_QUEUE = "githost-stuck";

/** Everything `object` has stuck, in place of what it said before; none, once nothing is. */
interface StuckMessage {
  /** The Durable Object's own id. */
  readonly object: string;
  readonly steps: readonly QueueStuck[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

const isStuck = (v: unknown): v is QueueStuck =>
  isRecord(v) &&
  typeof v["type"] === "string" &&
  Queue.IF_STUCK.some((means) => means === v["means"]) &&
  Number.isSafeInteger(v["since"]) &&
  Number.isSafeInteger(v["until"]);

/** Is `v` a message repo's githost-stuck consumer accepts? */
const isStuckMessage = (v: unknown): v is StuckMessage =>
  isRecord(v) &&
  typeof v["object"] === "string" &&
  v["object"] !== "" &&
  Array.isArray(v["steps"]) &&
  v["steps"].every(isStuck);

export type { StuckMessage };
export { STUCK_QUEUE, isStuckMessage };

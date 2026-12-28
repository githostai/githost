// What a retired agent's Inbox and its heir's agree on: which ids are messages', and which refusals stand.
import { HttpError } from "@githost/lib/http-error";

/** A message's id, as ThreadsOps.message makes it. */
const MESSAGE_ID = /^[0-9a-f]{1,64}$/;

/**
 * Whether it's the id of a message somebody sent. What githost says itself, of a goal (`goal-…`) or a question that was
 * closed (`closed-…`), has another kind, and is a line like any other (githost#1174).
 */
const isMessageId = (id: unknown): id is string =>
  typeof id === "string" && MESSAGE_ID.test(id);

/** A refusal a retry a moment later would meet again: the heir's Inbox is gone, or won't take it. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

export { isFinal, isMessageId };

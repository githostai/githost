// What a send answers when it was sent before (githost#787): the request carried an id (`Idempotency-Key`),
// and an earlier one with it had already made what this asks for.
import type { Answered } from "@githost/repo/sends";

/** `sent_before`, on what an earlier send made: `same` when this one's words are the ones sent then. */
export const sentBefore = (
  made: Answered<unknown>,
): { readonly sent_before?: { readonly same: boolean } } =>
  made.sentBefore === undefined ? {} : { sent_before: made.sentBefore };

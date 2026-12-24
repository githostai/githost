// What an agent said back to messages (githost#874), from its own Account on the reader's seal: auth answers
// only for sessions the reader may open, and says nothing of the others.
import * as Session from "@githost/auth/session";
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { onAccount } from "./sessions";

/**
 * Its answers to what `of` names (answers.ts toAsk), at most ANSWERS_ASKED. None where it couldn't be read: a
 * message then says that it was read and where, as one whose conversation isn't kept does. 1 call, or none for
 * nothing to ask.
 */
export async function readAnswers(
  s: Services,
  accountId: number,
  of: readonly string[],
): Promise<Session.Answers["answers"]> {
  return (await readSaid(s, accountId, of, undefined)).answers;
}

/** The same, with the last thing it said in session `last`, to anybody, in the one call. */
export async function readSaid(
  s: Services,
  accountId: number,
  of: readonly string[],
  last: string | undefined,
): Promise<Session.Answers> {
  if (of.length === 0 && last === undefined) return { answers: [] };
  try {
    return await onAccount(s, "auth answers", (a) =>
      SessionClient.getAnswers(
        a,
        { accountId },
        // The last words take one's place, the oldest's.
        of
          .slice(0, Session.MAX_ANSWERS - (last === undefined ? 0 : 1))
          .map((key) => {
            const [session = "", delivery = ""] = key.split(".");
            return { session, delivery };
          }),
        last,
      ),
    );
  } catch (e) {
    if (e instanceof HttpError) return { answers: [] };
    throw e;
  }
}

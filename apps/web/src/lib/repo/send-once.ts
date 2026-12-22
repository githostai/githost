// A write that carries its box's id (lib/sent.ts), and what the Repo says of the id: kept on the request's
// services for the page that answers (middleware.ts), since a form's page only passes a sentence on.
import { HttpError } from "@githost/lib/http-error";
import type { Answered } from "@githost/repo/sends";
import { ApiError } from "../api-error";
import { madeWord, type Posted, saidBefore } from "../sent";
import type { Services } from "../services/request";

/**
 * `send`, and what it made. Refused (409) when the id was stopped, when what it posted has since been
 * deleted, and when it had posted other words than these: nobody's change is dropped unsaid. `line`: a
 * comment on a line, which one box posts or adds to its writer's review (`draft`): the id that did one never
 * answers for the other, or a comment everyone reads would be called a draft.
 */
export async function sendOnce<T>(
  s: Services,
  madeOf: (made: T) => Posted,
  send: () => Promise<Answered<T>>,
  line?: "draft" | "posted",
): Promise<T> {
  const draft = line === "draft";
  let made: Answered<T>;
  try {
    made = await send();
  } catch (e) {
    if (
      !(e instanceof HttpError) ||
      (e.type !== "withdrawn" && e.type !== "used" && e.status !== 410)
    )
      throw e;
    s.sendSaid = "spent";
    throw new ApiError(
      409,
      e.type === "withdrawn"
        ? `You stopped this one, so it wasn't ${madeWord(draft)}. Send it again to ${draft ? "add" : "post"} it.`
        : e.type === "used"
          ? draft
            ? "This was already posted as a single comment, so it wasn't added to your review. Send it again to add it as well."
            : line === "posted"
              ? "This is already in your review, so it wasn't posted on its own. Send it again to post it as well."
              : "This was already sent as something else, so it wasn't posted. Send it again to post it as well."
          : `This was ${madeWord(draft)}, and has been deleted since, so it wasn't ${draft ? "added" : "posted"} again.`,
    );
  }
  if (made.sentBefore?.same === false) {
    s.sendSaid = madeOf(made);
    throw new ApiError(409, saidBefore(draft));
  }
  return made;
}

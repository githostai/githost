// A write that carries its box's id (lib/sent.ts), and what the Repo says of the id: kept on the request's
// services for the page that answers (middleware.ts), since a form's page only passes a sentence on.
import { HttpError } from "@githost/lib/http-error";
import type { Answered } from "@githost/repo/sends";
import { ApiError } from "../api-error";
import type { Posted } from "../sent";
import type { Services } from "../services/request";

/**
 * `send`, and what it made. Refused (409) when the id was stopped, when what it posted has since been
 * deleted, and when it had posted other words than these: nobody's change is dropped unsaid.
 */
export async function sendOnce<T>(
  s: Services,
  madeOf: (made: T) => Posted,
  send: () => Promise<Answered<T>>,
): Promise<T> {
  let made: Answered<T>;
  try {
    made = await send();
  } catch (e) {
    if (
      !(e instanceof HttpError) ||
      (e.type !== "withdrawn" && e.status !== 410)
    )
      throw e;
    s.sendSaid = "spent";
    throw new ApiError(
      409,
      e.type === "withdrawn"
        ? "You stopped this one, so it wasn't posted. Send it again to post it."
        : "This was posted, and has been deleted since, so it wasn't posted again.",
    );
  }
  if (made.sentBefore?.same === false) {
    s.sendSaid = madeOf(made);
    throw new ApiError(
      409,
      "This was already posted, in the words it had before you changed them.",
    );
  }
  return made;
}

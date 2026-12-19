import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api-error.ts";

/**
 * Reads about something the page has already found and may show, such as a pull request's files. One
 * that answers 404, or 401 to a stranger, has failed: the thing is there. So it's thrown on as an
 * error, which the page says and offers to try again (pages/500.astro), and never as "Not found"
 * (page.ts load), which would tell its reader the pull request is gone and a crawler to drop it.
 * Signed in, a 401 is the session's end, and stays load's to send to sign in.
 */
export async function alreadyFound<T>(
  signedIn: boolean,
  what: string,
  reads: () => Promise<T>,
): Promise<T> {
  try {
    return await reads();
  } catch (e) {
    const status =
      e instanceof ApiError || e instanceof HttpError ? e.status : undefined;
    if (status === 404 || (status === 401 && !signedIn))
      throw new Error(`${what} couldn't be read`, { cause: e });
    throw e;
  }
}

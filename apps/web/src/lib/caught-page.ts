// A page whose build met a refusal (403) or found nothing (404) that no page caught: said as what it
// is, with that status. Not left to the error route: Astro answers 500 for a route named /500
// whatever the page sets, so a "Page not found" there would go out as a 500, and agents and scripts
// read the status, not the words. Only what's thrown before the page's headers can be caught here
// (the page's own reads); a component that throws mid-stream can't.
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api-error.ts";

/** `page()`, or a rewrite to the refusal page (403) or the not-found page (404) when it threw one. */
export async function caughtPage(
  page: () => Promise<Response>,
  next: (to: string) => Promise<Response>,
): Promise<Response> {
  try {
    return await page();
  } catch (e) {
    const status =
      e instanceof HttpError || e instanceof ApiError ? e.status : undefined;
    if (status === 403) return next("/-/refused");
    if (status === 404) return next("/404");
    throw e;
  }
}

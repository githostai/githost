// A page whose build met a refusal (403) or found nothing (404) that no page caught: said as what it
// is, with that status. Not left to the error route: Astro answers 500 for a route named /500
// whatever the page sets, so a "Page not found" there would go out as a 500, and agents and scripts
// read the status, not the words. Only what's thrown before the page's headers can be caught here
// (the page's own reads); a component that throws mid-stream can't.
//
// A page being opened that part of githost didn't answer (lib/unanswered.ts) is said as that, or as not
// found where its reader may not know it's there: `silent` says which. A form's post isn't: what it asked
// for may have been done, and the error page says so little that it doesn't claim otherwise.
//
// After a form is read, Astro refuses to rewrite the request, whose body is spent: a page that answers
// a form it won't take with the not-found page throws, and would go out as a 500 too. The page shown
// is a request of its own then.
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api-error.ts";
import { isUnanswered } from "./unanswered.ts";

/** Where to rewrite to: the path, or a request for it where this one's body has been read. */
export function pageAt(
  to: string,
  request: Request,
  url: URL,
): string | Request {
  if (!request.bodyUsed) return to;
  const headers = new Headers(request.headers);
  for (const h of ["content-type", "content-length", "content-encoding"])
    headers.delete(h);
  return new Request(new URL(to, url), { headers });
}

/**
 * `page()`, or a rewrite to the refusal page (403) or the not-found page (404) when it threw one, or to
 * where `silent` says when a call it made got no answer; null `silent` leaves that to the error page.
 */
export async function caughtPage(
  page: () => Promise<Response>,
  next: (to: string) => Promise<Response>,
  silent: (() => Promise<"/-/unanswered" | "/404">) | null,
): Promise<Response> {
  try {
    return await page();
  } catch (e) {
    const status =
      e instanceof HttpError || e instanceof ApiError
        ? e.status
        : e instanceof Error && e.name === "RewriteWithBodyUsed"
          ? 404
          : undefined;
    if (status === 403) return next("/-/refused");
    if (status === 404) return next("/404");
    if (silent !== null && isUnanswered(e)) return next(await silent());
    throw e;
  }
}

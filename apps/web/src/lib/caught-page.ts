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
// Nor is a page of a repository that more people are reading than it has room for (lib/busy.ts).
//
// After a form is read, Astro refuses to rewrite the request, whose body is spent: a page that answers
// a form it won't take with the not-found page throws, and would go out as a 500 too. The page shown
// is a request of its own then.
//
// A post that isn't a form, to a page that reads one, is the sender's mistake: a 400 in plain words, since
// only a script sends one. Every page reads its form with `request.formData()`, so it's told here, by what
// workerd throws, and not in each page.
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api-error.ts";
import { isBusy } from "./busy.ts";
import { isUnanswered } from "./unanswered.ts";

/** What workerd's `formData()` throws for a body that isn't a form: no type, another type, no boundary, or cut short. */
function notAForm(e: unknown): boolean {
  return (
    e instanceof TypeError &&
    /form-?data|content-type|boundary string|multipart message/i.test(e.message)
  );
}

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
 * `page()`, or a rewrite to the refusal page (403) or the not-found page (404) when it threw one, or a
 * 400 when what was posted isn't a form, or a rewrite to where `silent` says when a call it made got no
 * answer; null `silent` leaves that to the error page.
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
    if (notAForm(e))
      return new Response(
        "This address takes a form, and what was sent isn't one. Send it as application/x-www-form-urlencoded or multipart/form-data.\n",
        {
          status: 400,
          headers: { "content-type": "text/plain; charset=utf-8" },
        },
      );
    if (silent !== null && isBusy(e)) return next("/-/busy");
    if (silent !== null && isUnanswered(e)) return next(await silent());
    throw e;
  }
}

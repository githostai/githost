import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { alreadyFound } from "./already-found";
import { ApiError } from "./api-error";

/**
 * Run API loads; a 404 (or "not visible to you") renders the not-found page. Signed out, a 401 is
 * a repository that is private or doesn't exist (the gateway answers both alike): not found too,
 * as on GitHub, never a hint that it's there. `what` names the read in the log when it's answered
 * so, with what refused it: a commit stored here answered 404 now and then, and nothing said why
 * (githost/program#485).
 */
export async function load<T>(
  Astro: AstroGlobal,
  fn: () => Promise<T>,
  what?: string,
): Promise<T | Response> {
  try {
    return await fn();
  } catch (e) {
    // ApiError is the gateway client's; HttpError is the target clients' (lib's), read alike.
    const status =
      e instanceof ApiError || e instanceof HttpError ? e.status : undefined;
    if (what !== undefined && (status === 404 || status === 401))
      console.warn(
        `not found: ${what}: ${String(status)} ${e instanceof Error ? e.message : ""}`,
      );
    if (status === 404) return Astro.rewrite("/404");
    if (status === 401)
      return Astro.locals.me === null
        ? Astro.rewrite("/404")
        : Astro.redirect("/signin", 303);
    throw e;
  }
}

/**
 * load, for reads about what the page has already found (its repository, by repoPage, say): one that
 * answers 404, or 401 to a stranger, is an error the page says and offers to try again
 * (alreadyFound), never "Page not found", which would tell its reader the thing is gone and a crawler
 * to drop it. Signed in, a 401 is still the session's end, sent to sign in. `what` names the reads in
 * the error, as "This repository's releases".
 */
export function loadFound<T>(
  Astro: AstroGlobal,
  what: string,
  fn: () => Promise<T>,
): Promise<T | Response> {
  return load(Astro, () => alreadyFound(Astro.locals.me !== null, what, fn));
}

/** The result of a form POST, carried across the redirect in the query string. */
export function flash(url: URL): { kind: "ok" | "bad"; text: string } | null {
  const ok = url.searchParams.get("done");
  const bad = url.searchParams.get("failed");
  if (bad !== null && bad !== "") return { kind: "bad", text: bad };
  if (ok !== null && ok !== "") return { kind: "ok", text: ok };
  return null;
}

/** The Overview's read marker (PUT /api/v3/user/marks/{thing}): where the person has caught up to
 *  in the feed, kept server-side so a phone and a laptop share it, as the Record home's does. */
// One per person: being caught up is the person's, not a page's (design-head, program#392).
export const FEED_MARK = "caught-up";

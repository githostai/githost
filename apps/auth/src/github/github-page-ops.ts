// A page of a public repository on GitHub, asked for as githost's own app: a copy from GitHub
// (repo's github-import) that was given no token. Without one GitHub counts requests by address, 60 an
// hour, and githost's address may be anybody's. With an app's client ID and secret it answers public data, 5,000 an
// hour for the app (docs.github.com, "Rate limits for the REST API").
//
// - **The secret stays here,** and goes to api.github.com alone, for the pages a copy reads and nothing
//   else (repo's `copied`). An instance that signs in at a GitHub Enterprise Server has that server's
//   secret, which is no use to github.com and must not go there: it has no app here.
// - **People sign in with the same app,** and GitHub may ban one that goes on asking past its limit. So githost stops
//   well before it: one count for the app and one for each account (limits.ts), and as soon as GitHub says
//   to stop, or has few left, the app's is closed for every copy until GitHub's hour starts over.
// - **What it answers is GitHub's,** status and all, or, while it's stopped, what GitHub says then. So a copy
//   waits as it does for GitHub itself.
import { HttpError } from "@githost/lib/http-error";
import { NO_APP, STATUS_HEADER } from "@githost/repo/github-as-the-app";
import { copied } from "@githost/repo/github-read";
import type { Env } from "../cloudflare.ts";
import { resolve } from "../signin/providers.ts";

/** The one key the app is counted under. */
const APP = "github-app";
/** Fewer than this left of GitHub's hour, and githost asks no more in it. */
const LEFT_ALONE = 1_000;
/** When GitHub says to stop and not until when: it asks for a minute at least. */
const PAUSE_MS = 60_000;
/** Its share of the hour spent, a copy looks again this much later: what it spent an hour ago comes free bit by bit. */
const SPENT_MS = 5 * 60_000;
/** An answer that says the ID and secret are wrong: nothing to ask again soon. */
const REFUSED_MS = 60 * 60_000;
/** The longest one answer of GitHub's stops it, whatever that says: its hour is over by then. */
const MAX_STOP_MS = 2 * 60 * 60_000;
/** What GitHub answers an app in an hour. Fewer, and it isn't counting these as the app's. */
const HOURLY = 5_000;
const WAIT_MS = 30_000;
/** What a copy reads of GitHub's headers. */
const KEPT = [
  "content-type",
  "link",
  "retry-after",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
] as const;

/** githost's own app at github.com, as Basic authorization; undefined where it has none. */
function appAt(env: Env): string | undefined {
  const github = resolve(env, "github");
  return github?.kind === "github" &&
    github.web === "https://github.com" &&
    github.api === "https://api.github.com"
    ? "Basic " + btoa(github.clientId + ":" + github.clientSecret)
    : undefined;
}

/** What GitHub says once a limit is spent. */
const stopped = (until: number, now: number): Response =>
  new Response(null, {
    headers: {
      [STATUS_HEADER]: "429",
      "retry-after": String(Math.max(1, Math.ceil((until - now) / 1000))),
    },
  });

const numberIn = (headers: Headers, name: string): number | undefined => {
  const text = headers.get(name);
  return text !== null && /^\d+$/.test(text) ? Number(text) : undefined;
};

/** GitHub's answer; 502 where it gives none. */
async function ask(url: string, authorization: string): Promise<Response> {
  try {
    return await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "githost-import",
        authorization,
      },
      // To wherever a renamed repository leads, the secret would go along.
      redirect: "manual",
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch {
    throw new HttpError({
      status: 502,
      type: "github-down",
      message: "GitHub didn't answer",
    });
  }
}

/** Whether a 403 is GitHub's limit on bursts, which it may say in words alone. */
const saysLimit = async (answer: Response): Promise<boolean> =>
  /rate limit|abuse/i.test(await answer.text());

/** Until when GitHub's answer has every copy stop; undefined: it may be asked again. Reads a 403's body. */
async function stopUntil(
  answer: Response,
  now: number,
): Promise<number | undefined> {
  const after = numberIn(answer.headers, "retry-after");
  const reset = numberIn(answer.headers, "x-ratelimit-reset");
  const left = numberIn(answer.headers, "x-ratelimit-remaining");
  if (answer.status === 401) return now + REFUSED_MS;
  if (after !== undefined && (answer.status === 403 || answer.status === 429))
    return now + Math.max(1, after) * 1000;
  if (left !== undefined && left < LEFT_ALONE)
    return reset === undefined
      ? now + PAUSE_MS
      : Math.max(now, reset * 1000) + 1000;
  return answer.status === 429 ||
    (answer.status === 403 && (await saysLimit(answer)))
    ? now + PAUSE_MS
    : undefined;
}

/**
 * GitHub's answer to `url`, for a copy into `accountId`'s repository. 404 `no-app` where githost has no
 * app at github.com, 422 for an address no copy reads. Four calls at most: the two counts, then GitHub and the app
 * closed, or when it opens.
 */
async function readPage(
  env: Env,
  url: string,
  accountId: number,
): Promise<Response> {
  const authorization = appAt(env);
  if (authorization === undefined)
    throw new HttpError({
      status: 404,
      type: NO_APP,
      message: "githost has no app of its own at github.com",
    });
  const page = copied(url);
  if (page === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "url: a page that a copy from GitHub reads",
    });
  const app = env.LimitDomain.getByName(APP);
  const share = env.LimitDomain.getByName("github-copy:" + String(accountId));
  if (!(await share.charge("GithubCopyLimiter")))
    return stopped(Date.now() + SPENT_MS, Date.now());
  if (!(await app.charge("GithubAppLimiter"))) {
    const until = await app.closedUntil("GithubAppLimiter");
    const now = Date.now();
    return stopped(until === 0 ? now + SPENT_MS : until, now);
  }
  const answer = await ask(page, authorization);
  const now = Date.now();
  const says = await stopUntil(answer, now);
  const until =
    says === undefined ? undefined : Math.min(says, now + MAX_STOP_MS);
  const hourly = numberIn(answer.headers, "x-ratelimit-limit");
  if (hourly !== undefined && hourly < HOURLY)
    console.error(
      `github: GitHub answers the sign-in app ${String(hourly)} requests an hour, not ${String(HOURLY)}`,
    );
  if (until !== undefined) await app.close("GithubAppLimiter", until);
  if (answer.status === 401)
    console.error(
      "github: GitHub doesn't accept the sign-in app's ID and secret",
    );
  // Said as a limit, so the copy waits: what's wrong isn't a token that anybody gave.
  if (until !== undefined && [401, 403, 429].includes(answer.status)) {
    if (!answer.bodyUsed) await answer.body?.cancel();
    return stopped(until, now);
  }
  const headers = new Headers({ [STATUS_HEADER]: String(answer.status) });
  for (const name of KEPT) {
    const value = answer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Why GitHub gave no page is in its status. Its words aren't passed on.
  if (answer.status === 200) return new Response(answer.body, { headers });
  if (!answer.bodyUsed) await answer.body?.cancel();
  return new Response(null, { headers });
}

export { readPage };

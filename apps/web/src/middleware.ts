// Unasked calls: one, after the answer: a page kept in the cache for signed-out readers, or an asset, each counted in
// the page's budget before it's made.
import { forAstrosLog } from "./lib/page-failure";
import { failureLine } from "@githost/lib/failure-line";
import { defineMiddleware } from "astro:middleware";
import { verifiable } from "@githost/auth/credential";
import { HttpError } from "@githost/lib/http-error";
import { count as countUnread } from "@githost/repo/inbox";
import { BUDGET, Budget, serverTiming, timingLine } from "./lib/budget";
import type { Env } from "./cloudflare";
import {
  addressKey,
  addressLimiter,
  chargeAddress,
  identify,
  limitedLine,
  meteredAs,
  sendsFile,
  tokenOf,
  type Identity,
} from "./lib/services/identity";
import { services } from "./lib/services/request";
import { timedEnv } from "./lib/services/timed";
import { FLASH_COOKIE, cookieFor, stamped, without } from "./lib/flash";
import {
  type Kept,
  type Refusal,
  KEPT_AS,
  keepable,
  onlyToCopy,
  refusalOf,
  unseen,
  wordsOf,
} from "./lib/kept-words";
import { KEY_SEND, NOT_A_KEY_PAGE, keysIn } from "./lib/key-in-words";
import {
  anew,
  ownPath,
  postedAt,
  saidBefore,
  sendingOf,
  stillUnsure,
  type Sending,
} from "./lib/sent";
import { pageOfFile } from "./lib/docs/sections";
import { TOP_LEVEL } from "./lib/nav";
import { isChangeover } from "./lib/changeover";
import {
  ANSWER_WITHIN_MS,
  DOT_WITHIN_MS,
  KNOWN_WITHIN_MS,
  answerWithin,
  isUnanswered,
  sendWithin,
} from "./lib/unanswered";
import { silenceAt } from "./lib/unanswered-reader";
import { caughtPage, pageAt } from "./lib/caught-page";
import { imageProxy } from "./lib/image-proxy/serve";
import { ZONE_COOKIE, onlyZoneCookie, runInZone, zoneOf } from "./lib/zone";
import {
  RENDER_HEADER,
  STRANGER_PROFILE_TTL_S,
  isKept,
  beaconSays,
  keptControl,
  pagesEntrypoint,
  viaPages,
} from "./lib/stranger-pages";
import {
  PROXY_PREFIX,
  importImageProxyRing,
  type OwnSite,
} from "@githost/lib/image-sign";
import { imageMarkerSigner } from "./lib/image-proxy/stream";

import {
  HOST_SESSION_COOKIE,
  SESSION_COOKIE,
  deleteSessionCookie,
  sessionCookieCounts,
  sessionLine,
} from "./lib/session-cookie";
// The sign-in pages (auth's own /signin/* endpoints redirect to them), including a new person
// choosing a username and the first-admin claim, and the status pages a page rewrites to (a
// signed-out page of a private repository renders /404).
const SIGN_IN_PAGES = [
  "/signin",
  "/join",
  "/join/refused",
  "/join/claim",
  "/join/link",
];
// /pricing and /features are the same for everyone and ask nobody who's there: their header is the docs' server island.
const PUBLIC = new Set([
  "/404",
  "/429",
  "/500",
  "/pricing",
  "/features",
  ...SIGN_IN_PAGES,
]);
// Public pages that still ask who's there: signed in, the sign-in pages say so (and the claim is
// made signed in), and a 404 keeps its header. Not /429 or /500: asking could fail the same way.
const ASKS_WHO = new Set(["/404", ...SIGN_IN_PAGES]);

/** First path segments that are pages of their own, never an owner (lib/nav.ts). */
const TOP = new Set<string>(TOP_LEVEL);
/** A repository's pages that stay behind sign-in: its people, its invitations and its settings.
 * Its search reads: scoped to one public repository it costs what its other pages do (a
 * stranger is answered only when every repo: is public, under the same per-address limit). */
const SIGNED_IN_REPO_PAGES = new Set(["people", "invitations", "settings"]);

/**
 * Whether a signed-out request may go on to the page: a GET or HEAD of a repository's page,
 * /<owner>/<repo>/…, but its people, invitations and settings. The page itself then asks
 * the Repo, which serves a public repository to anyone and answers for a private one exactly
 * as for one that doesn't exist (lib/page.ts renders the not-found page).
 */
export function repositoryRead(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const [, owner, repo, page] =
    /^\/([^/]+)\/([^/]+)(?:\/([^/]*))?/.exec(path) ?? [];
  if (owner === undefined || repo === undefined || TOP.has(owner)) return false;
  // A login starts with a letter or digit: /_server-islands/… (the docs' header) and /_astro/… aren't
  // anyone's repositories.
  if (!/^[a-z0-9]/i.test(owner)) return false;
  return page === undefined || !SIGNED_IN_REPO_PAGES.has(page);
}

/**
 * Whether a signed-out request may go on to a profile: a GET or HEAD of `/<login>` (a person's or an
 * organization's page) or `/agents/<login>` (where a person's and an agent's profiles render), as on
 * GitHub. The page shows what's public about a person or an organization, whatever they own, as
 * the API's /users/<login> answers anyone; it's the not-found page for a login that names neither
 * (none at all, or an agent's, which a stranger reads nothing of). An agent's sessions stay behind
 * sign-in. A stranger's profile renders at /-/profile/<login>, which
 * the agents page rewrites them to.
 */
export function profileRead(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const top = /^\/([^/]+)\/?$/.exec(path)?.[1];
  if (top !== undefined) return !TOP.has(top) && /^[a-z0-9]/i.test(top);
  if (/^\/-\/profile\/[^/]/.test(path)) return true;
  const agent = /^\/agents\/([^/]+)(?:\/([^/]+))?\/?$/.exec(path);
  return agent !== null && agent[2] !== "sessions";
}

/**
 * Whether a signed-out request may go on to Projects: a GET or HEAD of an organization's or a person's
 * list of them, or of a Project, its views and their exports, its status updates, its Insights and its archived items, as on GitHub. The page
 * shows public ones only, and answers for a private one exactly as for one that doesn't exist
 * (lib/projects/project-page.ts located). A Project's settings, workflows and copy stay behind sign-in.
 */
export function projectRead(method: string, path: string): boolean {
  return (
    (method === "GET" || method === "HEAD") &&
    /^\/(?:orgs|users)\/[^/]+\/projects(?:\/\d+(?:\/views\/\d+(?:\/export)?|\/insights|\/archive|\/updates)?)?\/?$/.test(
      path,
    )
  );
}

/**
 * Whether a signed-out request may go on to an organization's People or Agents page: a GET or HEAD of
 * `/orgs/<org>/people`, which shows a stranger only the members who made their membership public, as on
 * GitHub (#537), or `/orgs/<org>/agents`, which shows what its agents said about its public repositories
 * (#258). Their changes stay behind sign-in.
 */
export function peopleRead(method: string, path: string): boolean {
  return (
    (method === "GET" || method === "HEAD") &&
    /^\/orgs\/[^/]+\/(people|agents)\/?$/.test(path)
  );
}

/** Whether a request is a GET or HEAD of a sign-in page, which a stranger's address pays for. */
export function signInRead(method: string, path: string): boolean {
  return (
    (method === "GET" || method === "HEAD") && SIGN_IN_PAGES.includes(path)
  );
}

/** A repository's raw files, a web page as its frame loads it, archives and release files: bytes, not pages. */
const DOWNLOADS =
  /^\/[^/]+\/[^/]+\/(?:raw$|frame$|archive\/|releases\/download\/)/;

/** The edge cache strangers' profiles go in (a named cache: opening it is local, no subrequest). */
const STRANGER_CACHE = "strangers";

/** The Worker's bindings, loaded on use: prerendering in Node (/docs) loads this module too. */
const workerEnv = async () => (await import("cloudflare:workers")).env;
/** The bindings once per isolate, loaded on first use. */
let bound: ReturnType<typeof workerEnv> | undefined;
const boundEnv = (): ReturnType<typeof workerEnv> => (bound ??= workerEnv());

/**
 * `res` with the renderer's image markers signed as it streams (lib/image-proxy/sign.ts), when it's
 * HTML or JSON: pages, and the islands' reads, which carry rendered Markdown. Signing at serve
 * time keeps every cache of rendered HTML free of MACs, so no cached copy outlives its URLs. An
 * image of this instance's own (`own`: the request's origin and githost's reserved first segments) that its reader may read goes to its
 * plain path instead, loaded with the reader's access (ownImagePath).
 */
async function signImages(res: Response, own: OwnSite): Promise<Response> {
  const type = res.headers.get("content-type") ?? "";
  if (res.body === null || !/^(text\/html|application\/json)/.test(type))
    return res;
  const ring = await importImageProxyRing((await workerEnv()).IMAGE_PROXY_KEYS);
  const body = res.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(imageMarkerSigner(ring, Date.now(), own))
    .pipeThrough(new TextEncoderStream());
  const out = new Response(body, res);
  out.headers.delete("content-length");
  return out;
}

/**
 * Addresses this isolate has seen go over the AnonLimiter with credentials that didn't verify, and until
 * when (identity.ts): such an address is refused before auth is asked, even with a good cookie.
 */
const over = new Map<string, number>();
/**
 * Addresses whose strangers' page views went over, kept apart: signed-out browsing from an address
 * (an office, a school, a phone network) mustn't refuse the people signed in behind it.
 */
const browsing = new Map<string, number>();

/** Cloudflare's guess at the zone of the address a request came from (`request.cf.timezone`). */
function guessedZone(request: Request): string | undefined {
  const cf: unknown = Reflect.get(request, "cf");
  const zone: unknown =
    typeof cf === "object" && cf !== null
      ? Reflect.get(cf, "timezone")
      : undefined;
  return typeof zone === "string" ? zone : undefined;
}

// Every request runs in its reader's zone (lib/zone.ts), which lib/format.ts writes moments in.
export const onRequest = defineMiddleware((ctx, next) => {
  const slot = {
    zone: zoneOf(ctx.cookies.get(ZONE_COOKIE)?.value, guessedZone(ctx.request)),
  };
  return runInZone(slot, async () =>
    nothingFound(
      await keepingWords(ctx, next, slot).catch((e: unknown) => {
        throw forAstrosLog(ctx.routePattern, e);
      }),
      ctx.locals.me === null,
      ctx.locals.unsaid === true,
    ),
  );
});

/**
 * A 404 says that alone, for whatever reason it's one: not which calls were made to answer it. Nor does a
 * signed-out reader's redirect, or anything else a repository answers them that isn't a page kept for everyone
 * (`unsaid`), which come from the same place (lib/stranger-pages.ts).
 */
function nothingFound(
  res: Response,
  signedOut: boolean,
  unsaid: boolean,
): Response {
  const sent = signedOut && res.status >= 300 && res.status < 400;
  if (res.status !== 404 && !sent && !unsaid) return res;
  const out = new Response(res.body, res);
  for (const name of [...out.headers.keys()])
    if (name === "server-timing" || name.startsWith("x-githost-"))
      out.headers.delete(name);
  return out;
}

const handle = async (
  ctx: Parameters<Parameters<typeof defineMiddleware>[0]>[0],
  next: Parameters<Parameters<typeof defineMiddleware>[0]>[1],
  slot: { zone: string | undefined },
): Promise<Response> => {
  const began = Date.now();
  // An outside image from rendered Markdown (lib/image-proxy/serve.ts): no session, no page view,
  // its own few subrequests, and nothing of the viewer's goes out with it.
  if (ctx.url.pathname.startsWith(PROXY_PREFIX)) {
    const env = await workerEnv();
    const budget = new Budget(BUDGET, true);
    budget.label = "UI /-/img/";
    const { waitUntil } = await import("cloudflare:workers");
    const res = await imageProxy(ctx.request.method, ctx.url.pathname, {
      ring: await importImageProxyRing(env.IMAGE_PROXY_KEYS),
      store: env.assets,
      send: (u, init) => fetch(u, init),
      now: Date.now(),
      spend: (what) => budget.spend(what),
      keep: (p) => waitUntil(p),
    });
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  // A form's outcome shows in the banner only when githost's own redirect put it there
  // (lib/flash.ts): a link that writes its own `done=` or `failed=` opens the page without it.
  if (
    (ctx.request.method === "GET" || ctx.request.method === "HEAD") &&
    !(await stamped(ctx.url, ctx.cookies.get(FLASH_COOKIE)?.value))
  ) {
    const res = new Response(null, {
      status: 303,
      headers: { location: without(ctx.url), "cache-control": "no-store" },
    });
    res.headers.set("x-githost-web-subrequests", "0");
    return res;
  }
  const session =
    ctx.cookies.get(HOST_SESSION_COOKIE)?.value ??
    ctx.cookies.get(SESSION_COOKIE)?.value ??
    null;
  ctx.locals.session = session;
  // Charter: a small, fixed number of subrequests per invocation. Every page's calls count here,
  // and past the budget the page fails (in every mode: no UI page needs more).
  const budget = new Budget(BUDGET, true);
  budget.label = `UI ${ctx.url.pathname}`;
  budget.began = began;
  // The page's bindings, each call timed into its budget for the Server-Timing header.
  // A page being opened waits so long for each and no longer (lib/unanswered.ts), as does a form that's
  // posted once however often it's sent (lib/sent.ts): not another form's post, a
  // download, or what a script asks for (pages/-/), which may hold its answer back on purpose.
  const opening =
    (ctx.request.method === "GET" || ctx.request.method === "HEAD") &&
    !ctx.url.pathname.startsWith("/-/") &&
    !DOWNLOADS.test(ctx.url.pathname);
  const once = ctx.locals.sending !== undefined;
  let timedBound: Promise<Env> | undefined;
  const pageEnv = (): Promise<Env> =>
    (timedBound ??= boundEnv().then((e) =>
      timedEnv(e, budget, opening ? answerWithin : once ? sendWithin : null),
    ));
  ctx.locals.me = null;
  ctx.locals.unread = null;
  const path = ctx.url.pathname;
  // Rendered by the cache-enabled `Pages` entrypoint (src/entry/worker.ts), which only the default
  // entry reaches, after charging: the default entry strips this header from whatever arrives.
  const rendering = ctx.request.headers.get(RENDER_HEADER) === "1";
  const rid = ctx.request.headers.get("cf-ray") ?? crypto.randomUUID();
  const ip = ctx.request.headers.get("cf-connecting-ip");
  const https = ctx.url.protocol === "https:";
  const status = async (to: string): Promise<Response> => {
    const res = await next(to);
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  };
  // The documentation is public and the same for everyone: no call, so a docs page makes no
  // subrequests (most are prerendered; /docs/search renders here).
  // (Prerendering asks for /docs as /docs.html.)
  const docs = /^\/docs(?:$|\/|\.html$)/.test(path);
  // The changelog, likewise: prerendered for everyone, with its pictures beside it as static assets.
  const changelog = /^\/changelog(?:$|\/|\.html$)/.test(path);
  // The docs' header, a server island (components/docs/DocsHeader.astro): signed in, who and the
  // unread count, as on any page; signed out, the reader's header, not a redirect.
  const readerHeader = path === "/_server-islands/DocsHeader";
  // `gh codespace ssh`'s tunnel into a codespace (pages/-/machine/[op].ts): its credential is the tunnel
  // token gh presents, never a session, so no sign-in page stands in its way.
  const tunnel = path === "/-/machine/tunnel";
  // An image in what someone wrote (githost/githost#482), as a page or an API client fetches it.
  const image =
    ctx.request.method === "GET" &&
    /^\/[^/]+\/[^/]+\/images\/[^/]+$/.test(path);
  // A repository's downloads (raw files, archives, images, and a web page as its frame loads it): bytes only, so the answer never sets,
  // refreshes or drops a cookie, whatever the session did.
  const download = image || DOWNLOADS.test(path);
  // A download takes any credential the API takes: with no session cookie, the
  // token in Authorization (curl, an agent, a CI job's script), verified on `core`.
  const bearer =
    download && session === null
      ? tokenOf(ctx.request.headers.get("authorization"))
      : null;
  const credential = session ?? bearer;
  const isPublic =
    docs ||
    changelog ||
    PUBLIC.has(path) ||
    path.startsWith("/_astro/") ||
    path.startsWith("/brand/") ||
    /^\/(favicon[^/]*|icon-[^/]*|app-icon-[^/]*|manifest\.webmanifest)$/.test(
      path,
    );

  // Who it's for: the session cookie, opaque here, verified by auth on the Account it names (one
  // call), or charged to the address when it doesn't verify (lib/services/identity.ts). Of the
  // public pages, only ASKS_WHO's ask.
  let seal: string | null = null;
  let viewerId: number | null = null;
  // Whether this browser sent a session auth no longer takes: someone who was signed in and now
  // isn't, through nothing they did. Every page they ask for then goes to sign in, saying so, and
  // back here after (not the front page, or a private repository's "not found").
  let ended = false;
  // The request's services (locals.services), for whoever it turned out to be: set before any
  // page renders, the 429 page included.
  const setServices = (): void => {
    ctx.locals.services = services({
      env: pageEnv,
      seal,
      viewerId,
      rid,
      budget,
      address: { key: addressKey(ip), over },
      // A fresh seal for the same cookie, when a grant refusal asks for one (lib/grant.ts).
      reverify: async () => {
        if (credential === null) return null;
        const env = await boundEnv();
        const again = await identify(
          {
            cookie: credential,
            ip,
            method: meteredAs(ctx.request.method, ctx.routePattern),
            transfer: sendsFile(ctx.request.method, ctx.routePattern),
            fetchMode: ctx.request.headers.get("sec-fetch-mode"),
            rid,
            token: bearer !== null,
          },
          {
            AccountDomain: env.AccountDomain,
            AnonLimiter: addressLimiter(env.LimitDomain, "AnonLimiter"),
            spend: () => undefined,
            now: Date.now(),
            over,
          },
        );
        return again.kind === "viewer" ? again.seal : null;
      },
    });
  };
  const writing = ctx.locals.writing;
  // Whoever its session cookie names, ended or not: whose words these are (keepingWords).
  if (writing !== undefined && credential !== null)
    writing.account = verifiable(credential)?.accountId ?? null;
  if (credential !== null && (!isPublic || ASKS_WHO.has(path))) {
    const env = await boundEnv();
    // The reader's own Account and Inbox, waited for as the page's calls are; timed below, by name.
    const waited = (ms: number) =>
      timedEnv(env, null, opening || once ? () => ms : null);
    // One line per session check, accepted or not (lib/session-cookie.ts): the only record of why
    // a page asked someone to sign in.
    const logSession = (outcome: string, drop: boolean): void => {
      if (bearer !== null) return;
      console.log(
        sessionLine({
          cookies: sessionCookieCounts(ctx.request.headers.get("cookie")),
          account: verifiable(credential)?.accountId ?? null,
          outcome,
          drop,
          method: ctx.request.method,
          rid,
        }),
      );
    };
    let id: Identity;
    try {
      id = await budget.time("AccountDomain identify", () =>
        identify(
          {
            cookie: credential,
            ip,
            method: meteredAs(ctx.request.method, ctx.routePattern),
            transfer: sendsFile(ctx.request.method, ctx.routePattern),
            fetchMode: ctx.request.headers.get("sec-fetch-mode"),
            rid,
            token: bearer !== null,
          },
          {
            AccountDomain: waited(ANSWER_WITHIN_MS).AccountDomain,
            AnonLimiter: addressLimiter(env.LimitDomain, "AnonLimiter"),
            spend: (what) => budget.spend(what),
            now: Date.now(),
            over,
          },
        ),
      );
    } catch (e) {
      logSession(
        `threw ${e instanceof HttpError ? String(e.status) : "error"}`,
        false,
      );
      // The error page renders the header, which reads services: they exist, with no viewer.
      setServices();
      // Mid-deploy, still: githost is updating, said calmly (pages/500.astro), never as an error.
      if (isChangeover(e)) {
        ctx.locals.changeover = true;
        // A route named /500 answers 500 whatever it sets; this one is a 503 with its wait.
        const page = await status("/500");
        return new Response(page.body, { status: 503, headers: page.headers });
      }
      // Their account is silent: said, never as signed out, and the page opens by itself.
      if ((opening || once) && isUnanswered(e)) {
        ctx.locals.silent = { name: null, account: true };
        if (opening) return status("/-/unanswered");
      }
      throw e;
    }
    logSession(
      id.kind === "limited" ? `limited by ${id.by}` : id.kind,
      id.kind === "anonymous" && id.dropCookie && !download,
    );
    if (id.kind === "limited") {
      if (id.by === "address")
        console.log(
          limitedLine({ limiter: "AnonLimiter", route: ctx.routePattern, rid }),
        );
      // The 429 page renders the header, which reads services: they exist, with no viewer.
      setServices();
      ctx.locals.retryAfter = id.retryAfter;
      ctx.locals.limitedBy = id.by;
      ctx.locals.retryPath = path + ctx.url.search;
      return status("/429");
    }
    if (id.kind === "refused")
      return new Response(`${id.message}\n`, {
        status: 401,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-githost-web-subrequests": String(budget.used),
        },
      });
    if (id.kind === "anonymous") {
      if (id.dropCookie && !download) {
        deleteSessionCookie(ctx.cookies, https);
        ended = true;
      }
    } else {
      seal = id.seal;
      viewerId = id.viewer.accountId;
      ctx.locals.me = {
        name: id.viewer.name,
        kind: id.viewer.kind,
        admin: id.viewer.admin,
        zone: id.viewer.zone,
      };
      // Their unread count for the header's dot. A missing or failing count only means no dot.
      budget.spend("inbox unread");
      const token = id.seal;
      ctx.locals.unread = await budget
        .time("InboxDomain unread", () =>
          countUnread(
            { InboxDomain: waited(DOT_WITHIN_MS).InboxDomain, token },
            { accountId: id.viewer.accountId },
          ),
        )
        .then(
          (c) => c.unread,
          () => null,
        );
    }
  }
  setServices();
  // Words kept for one account, sent again while another is signed in: shown, never sent as theirs.
  if (
    writing !== undefined &&
    viewerId !== null &&
    writing.as !== null &&
    writing.as !== String(viewerId)
  ) {
    writing.another = true;
    return new Response(null, { status: 409 });
  }
  // A stranger at / gets the front page (below), which is its own route.
  const strangerAtRoot =
    ctx.locals.me === null &&
    path === "/" &&
    (ctx.request.method === "GET" || ctx.request.method === "HEAD");
  // A page asked for with a session that just ended: sign in again, whatever the page.
  const endedPage =
    ended &&
    !isPublic &&
    !readerHeader &&
    (ctx.request.method === "GET" || ctx.request.method === "HEAD");
  // Signed out, a repository's page, a profile, an org's people or agents, or a Project: the stranger's page-view limit, by the address Cloudflare saw
  // (one call; no viewer, so locals.me stays null and pages leave out what's someone's own). The
  // sign-in pages too: each reads auth's sign-in info, under the same per-address limit.
  const projects = projectRead(ctx.request.method, path);
  const read =
    ctx.locals.me === null &&
    !isPublic &&
    !endedPage &&
    (repositoryRead(ctx.request.method, path) ||
      profileRead(ctx.request.method, path) ||
      peopleRead(ctx.request.method, path) ||
      projects);
  const charged =
    read || (ctx.locals.me === null && signInRead(ctx.request.method, path));
  // A truly anonymous GET of a repository's page may be served from, and fill, the edge cache:
  // keyed by the URL alone, so only requests whose render depends on nothing but the URL may touch
  // it. That means no Authorization and no Cookie header but the zone's, not just no session: a render can
  // read any cookie it's sent, and the next cookie
  // someone adds that changes a page must not carry one visitor's page to another through here.
  // Projects are never kept: one just made private stops showing with the next request.
  // An org's people and agents are never kept either: someone who makes their membership private, or a
  // repository that stops showing its agents, stops showing with the next request.
  const people = peopleRead(ctx.request.method, path);
  const cacheable =
    read &&
    !projects &&
    !people &&
    ctx.request.method === "GET" &&
    session === null &&
    !ctx.request.headers.has("authorization") &&
    onlyZoneCookie(ctx.request.headers.get("cookie"));
  // A render that may be kept for someone else writes no one's zone: its moments read relative,
  // and each browser writes the rest in its own (Layout's script). The zone cookie alone doesn't
  // stop a page being kept: such a render never reads it.
  if (cacheable || rendering) slot.zone = undefined;
  const cacheKey = new Request(ctx.url.origin + path + ctx.url.search);
  // A repository's page goes to Workers Caching (lib/stranger-pages.ts); a profile to the named cache.
  const repoPage = repositoryRead(ctx.request.method, path);
  if (charged && !rendering) {
    // However it's asked for: a cookie or a HEAD, which are rendered here, change nothing about it.
    ctx.locals.unsaid = read && repoPage;
    // A page view is charged to PageLimiter, apart from the address's API calls (AnonLimiter), so
    // many readers behind one address (a phone network, an office) can read together. A raw file is
    // what a page embeds (a README's images): charged on RawLimiter, under its own key, so a
    // stranger's images don't spend their page views. Archives and release downloads are bytes a
    // script fetches, not pages, so they stay on AnonLimiter.
    const raw = image || (download && /\/(?:raw|frame)$/.test(path));
    const env = await boundEnv();
    const limiter = raw
      ? "RawLimiter"
      : download
        ? "AnonLimiter"
        : "PageLimiter";
    const ok = await budget.time(limiter, () =>
      chargeAddress(
        raw ? `raw:${addressKey(ip)}` : addressKey(ip),
        { name: limiter, binding: addressLimiter(env.LimitDomain, limiter) },
        {
          spend: (what) => budget.spend(what),
          now: Date.now(),
          over: browsing,
        },
      ),
    );
    if (!ok) {
      console.log(limitedLine({ limiter, route: ctx.routePattern, rid }));
      ctx.locals.retryAfter = 60;
      ctx.locals.limitedBy = "address";
      ctx.locals.retryPath = path + ctx.url.search;
      return status("/429");
    }
    // Charged; a repository's page from the cache-enabled entrypoint: one that isn't kept as it comes,
    // any other once repo's beacon says public (two calls, asked together, no Durable Object on a
    // hit). No answer, or neither: rendered here.
    if (cacheable && repoPage) {
      const env = await boundEnv();
      const pages = pagesEntrypoint(
        (await import("cloudflare:workers")).exports,
      );
      const forwarded =
        pages === null
          ? null
          : await viaPages(path, ctx.url.origin + path + ctx.url.search, {
              beacon: (owner, name) =>
                budget.time("beacon", async () =>
                  beaconSays(
                    // Unanswered, it's rendered here, which asks the repository itself.
                    await timedEnv(
                      env,
                      null,
                      () => KNOWN_WITHIN_MS,
                    ).RepoService.fetch(
                      `https://repo.local/-/vis/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
                    ),
                  ),
                ),
              pages: (url) =>
                budget.time("pages", () => pages.fetch(new Request(url))),
              spend: (what) => budget.spend(what),
            });
      if (forwarded !== null) {
        ctx.locals.unsaid = !isKept(forwarded);
        // Signed here, never in the kept copy (signImages); the browser keeps nothing.
        const out = await signImages(new Response(forwarded.body, forwarded), {
          origin: ctx.url.origin,
          reserved: TOP,
        });
        // A page still being written as it's sent stays uncompressed (commit/[oid].astro).
        const whole = !(forwarded.headers.get("cache-control") ?? "").includes(
          "no-transform",
        );
        out.headers.set(
          "cache-control",
          whole ? "private, no-store" : "private, no-store, no-transform",
        );
        out.headers.set("x-githost-cache", "pages");
        const rendered = forwarded.headers.get("x-githost-web-subrequests");
        if (rendered !== null)
          out.headers.set("x-githost-pages-subrequests", rendered);
        // The page's own times end where its render began, and are another reader's when it was kept:
        // these are this reader's, with the wait for a sleeping repository to wake (githost#796).
        out.headers.append(
          "server-timing",
          serverTiming(Date.now() - began, budget.took, "here-"),
        );
        out.headers.set("x-githost-web-subrequests", String(budget.used));
        return out;
      }
    }
    // Charged; a stranger's copy of a profile rendered in the last STRANGER_PROFILE_TTL_S seconds answers
    // without reaching auth or repo (one cache call). A failing cache is a miss.
    if (cacheable && !repoPage) {
      budget.spend("cache.match");
      const hit = await caches
        .open(STRANGER_CACHE)
        .then((c) => c.match(cacheKey))
        .catch(() => undefined);
      if (hit !== undefined) {
        const out = new Response(hit.body, hit);
        out.headers.set("cache-control", "private, no-store");
        out.headers.set("x-githost-cache", "hit");
        out.headers.set("x-githost-web-subrequests", String(budget.used));
        return out;
      }
    }
    // The header asks whether a stranger can join (AppHeader's "Get started"): start that now, so
    // it's answered by the time the header renders instead of after the page's own calls
    // (memoized per request; the header awaits the same promise).
    ctx.locals.services.signInInfo().catch(() => undefined);
  }
  // Signed out at /: the instance's public front page (pages/-/front.astro, under "-", which no login can be), served at / itself.
  const front = strangerAtRoot;
  // Signed out, /search?repo=…: the header's scope, which only redirects to that repository's own
  // search (no call), where the repository's read applies. Unscoped search stays behind sign-in.
  const scopedSearch =
    ctx.locals.me === null &&
    path === "/search" &&
    ctx.url.searchParams.has("repo") &&
    (ctx.request.method === "GET" || ctx.request.method === "HEAD");
  if (
    ctx.locals.me === null &&
    !isPublic &&
    (endedPage ||
      (!front && !read && !readerHeader && !tunnel && !scopedSearch))
  ) {
    // A server island on a page a stranger may read (ModsHere beside a public repository's About)
    // fetches its HTML and puts it in place: sent to sign in, it put the sign-in page, its h1 and
    // form, inside the repository's. Signed out, an island that isn't public draws nothing.
    if (path.startsWith("/_server-islands/")) {
      const res = new Response("", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
      res.headers.set("x-githost-web-subrequests", String(budget.used));
      return res;
    }
    // Our JSON reads (pages/-/read/), a machine's calls (pages/-/machine/) and the zone a page says (pages/-/zone.ts)
    // answer a script, which
    // can't follow a sign-in page: a 401 it handles (the Activity island goes to sign in itself). Sent
    // to sign in, fetch follows it, and a PUT saving a file came back 200 with the sign-in page, read
    // as saved (program#489).
    if (
      path.startsWith("/-/read/") ||
      path.startsWith("/-/machine/") ||
      path === "/-/zone"
    ) {
      const res = new Response(
        JSON.stringify({ message: "Requires authentication" }),
        {
          status: 401,
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
      res.headers.set("x-githost-web-subrequests", String(budget.used));
      return res;
    }
    const back = path + ctx.url.search;
    const to = new URLSearchParams();
    if (back !== "/") to.set("next", back);
    if (ended) to.set("again", "1");
    const res = ctx.redirect(`/signin${to.size > 0 ? `?${to}` : ""}`, 303);
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  // A /docs address that reached the Worker but isn't search: the pages are prerendered static
  // assets, so this is a miss. A docs 404 here, not the [owner]/[repo] route ("docs" is reserved).
  if (docs && !ctx.isPrerendered && !/^\/docs\/search(?:\.json)?$/.test(path)) {
    // A page's file name, as GitHub shows it: the page.
    const to = pageOfFile(path);
    if (to !== undefined) {
      const res = new Response(null, {
        status: 301,
        headers: { location: to },
      });
      res.headers.set("x-githost-web-subrequests", String(budget.used));
      return res;
    }
    ctx.locals.docsMissing = path;
    const res = await next("/-/docs-missing");
    res.headers.set("x-githost-web-subrequests", String(budget.used));
    return res;
  }
  const rendered = await caughtPage(
    () => (front ? next("/-/front") : next()),
    (to) => next(pageAt(to, ctx.request, ctx.url)),
    opening
      ? async () => {
          const silence = await silenceAt(path, ctx.locals.services);
          if (!silence.known) return "/404";
          ctx.locals.silent = { name: silence.name, account: false };
          return "/-/unanswered";
        }
      : null,
  );
  // Prerendered pages (the docs, the changelog) are built in Node, hold no rendered Markdown of
  // anyone's, and have no bindings to sign with.
  // Nor a cached render: the default entry signs it as it passes it on.
  const res =
    ctx.isPrerendered || rendering
      ? rendered
      : await signImages(rendered, { origin: ctx.url.origin, reserved: TOP });
  // A redirect carrying a form's outcome stamps it, so the page after may show it (lib/flash.ts).
  const flashed =
    res.status >= 300 && res.status < 400
      ? await cookieFor(res.headers.get("location"), ctx.url, https)
      : null;
  if (flashed !== null) res.headers.append("set-cookie", flashed);
  res.headers.set("x-githost-web-subrequests", String(budget.used));
  // What the page waited on, to its headers: read in the viewer's own devtools.
  res.headers.set(
    "server-timing",
    serverTiming(Date.now() - began, budget.took),
  );
  res.headers.set("x-content-type-options", "nosniff");
  res.headers.set("referrer-policy", "same-origin");
  // An HTML file as it runs (pages/[owner]/[repo]/frame.ts) says itself that only githost's own pages may frame it.
  if (!/^\/[^/]+\/[^/]+\/frame$/.test(path))
    res.headers.set("x-frame-options", "DENY");
  // A cached render's page is kept for STRANGER_TTL_S when it's a 200 page with no cookie.
  if (rendering) res.headers.set("cache-control", keptControl(res));
  if (!res.headers.has("cache-control"))
    res.headers.set("cache-control", "private, no-store");
  // A stranger's 200 page of a profile that sets no cookie goes into the named cache for
  // STRANGER_PROFILE_TTL_S; a 404, a redirect or a cookie never does.
  if (
    cacheable &&
    !repoPage &&
    !rendering &&
    res.status === 200 &&
    !res.headers.has("set-cookie") &&
    (res.headers.get("content-type") ?? "").startsWith("text/html")
  ) {
    const stored = new Response(res.clone().body, res);
    stored.headers.set(
      "cache-control",
      `public, max-age=0, s-maxage=${STRANGER_PROFILE_TTL_S}`,
    );
    // Counted now, and run after the response so the stranger isn't kept waiting for it.
    budget.spend("cache.put");
    const { waitUntil } = await import("cloudflare:workers");
    waitUntil(
      caches
        .open(STRANGER_CACHE)
        .then((c) => c.put(cacheKey, stored))
        .catch(() => undefined),
    );
    res.headers.set("x-githost-cache", "miss");
    res.headers.set("x-githost-web-subrequests", String(budget.used));
  }
  return timedToTheEnd(res, ctx, budget);
};

/**
 * The answer, or when it's a form's save that didn't happen and the answer would drop what was
 * written, a page with the words still in it (pages/-/kept.astro; lib/kept-words.ts says why and
 * which forms). One place for every way a save is lost: refused, signed out, over a limit, no longer
 * allowed, or failed. A comment, a review or a new issue that nobody can say was posted gets a page
 * that sends it again (pages/-/unsure.astro; lib/sent.ts). The words go only into those pages: never an
 * address, a log line or a cache.
 */
async function keepingWords(
  ctx: Parameters<typeof handle>[0],
  next: Parameters<typeof handle>[1],
  slot: Parameters<typeof handle>[2],
): Promise<Response> {
  if (!keepable(ctx.request)) return handle(ctx, next, slot);
  const entries = await ctx.request
    .clone()
    .formData()
    .then(
      (f) => [...f.entries()],
      () => [],
    );
  // Read before the page runs: a rewrite changes ctx.url. A form sent past a key that isn't one (pages/-/not-a-key.astro)
  // is still the form it was: if that fails, it's sent again to where it was going.
  const past = entries.find(([name]) => name === KEY_SEND)?.[1];
  const going =
    ctx.url.pathname === NOT_A_KEY_PAGE && typeof past === "string"
      ? ownPath(past)
      : undefined;
  const from = new URL(going ?? ctx.url, ctx.url);
  const written = wordsOf(entries);
  const sending = sendingOf(entries, from.pathname + from.search);
  if (written === null && sending === null) return handle(ctx, next, slot);
  // An approval with no words is still sent again when nothing answered it.
  const words = written ?? { fields: unseen(entries), secret: false };
  const as = entries.find(([name]) => name === KEPT_AS)?.[1];
  const writing: NonNullable<App.Locals["writing"]> = {
    as: typeof as === "string" ? as : null,
    account: null,
    another: false,
  };
  ctx.locals.writing = writing;
  if (sending !== null) ctx.locals.sending = sending.id;
  let res: Response | null = null;
  let error: unknown;
  try {
    res = await handle(ctx, next, slot);
  } catch (e) {
    error = e;
    // Its name and message alone: an error can carry the form it failed on.
    console.error(failureLine("a form's post failed", e));
  }
  const updating = ctx.locals.changeover === true || isChangeover(error);
  // The page the form is on, which a page about what was sent from it isn't.
  const page = sending === null ? from : new URL(sending.to, from);
  const lost = writing.another
    ? ("another" as const)
    : await refusalOf(res, error, page, words.fields, updating);
  // Nothing to draw a page with (the bindings themselves failed): the error page, as ever.
  const drawn = "services" in ctx.locals;
  // Whoever wrote it: the account it was kept for, or the one its session cookie names.
  const writer =
    writing.as ?? (writing.account === null ? null : String(writing.account));
  const said = drawn ? ctx.locals.services.sendSaid : null;
  if (drawn && sending !== null && writer !== null && lost !== "another") {
    if (said !== null && said !== "spent") {
      ctx.locals.kept = {
        action: sending.to,
        fields: anew(words.fields),
        sendAs: writer,
        secret: false,
        signedOut: false,
        why: saidBefore(sending.draft),
        back: sending.to,
        status: 409,
        posted: {
          href: postedAt(sending.on, said),
          made: `${said.kind}:${String(said.made)}`,
        },
        draft: sending.draft,
      };
      return drawnAt("/-/kept", ctx, next, from, res);
    }
    const unsure =
      said === "spent" || lost === null
        ? null
        : await unsureOf(ctx, sending, lost, error, updating);
    if (unsure !== null) {
      ctx.locals.unsure = {
        sending,
        fields: words.fields,
        sendAs: writer,
        ...unsure,
      };
      return drawnAt("/-/unsure", ctx, next, from, res);
    }
  }
  if ((lost === null || written === null) && res !== null) return res;
  if (lost === null || written === null || !drawn) {
    if (res !== null) return res;
    throw error;
  }
  const kept: Kept = {
    action: from.pathname + from.search,
    fields: said === "spent" ? anew(words.fields) : words.fields,
    sendAs:
      lost === "another" ||
      words.secret ||
      // A key is taken out and the rest sent again, whatever page it was written on.
      (onlyToCopy(lost.status, words.fields) && keysIn(lost.why) === undefined)
        ? null
        : writer,
    secret: words.secret,
    signedOut: lost !== "another" && lost.signedOut,
    unknown: lost !== "another" && lost.unknown,
    ...(lost === "another"
      ? {
          why: `You're signed in as ${ctx.locals.me?.name ?? "someone else"}, and this was written from another account, so it wasn't sent.`,
          back: from.pathname + from.search,
          status: 409,
        }
      : { why: lost.why, back: lost.back, status: lost.status }),
  };
  ctx.locals.kept = kept;
  return drawnAt("/-/kept", ctx, next, from, res);
}

/**
 * What the page says when nobody can tell whether `sending` was posted: nothing answered, githost failed, or an
 * earlier try went unanswered and this one was refused. Null when it surely wasn't, or when its reader
 * may not know that what didn't answer is there: then it's "not found", as ever (lib/unanswered-reader.ts).
 */
async function unsureOf(
  ctx: Parameters<typeof handle>[0],
  sending: Sending,
  lost: Refusal,
  error: unknown,
  updating: boolean,
): Promise<Pick<
  NonNullable<App.Locals["unsure"]>,
  "name" | "account" | "why" | "status" | "signedOut"
> | null> {
  if (isUnanswered(error) && !updating) {
    const account = ctx.locals.silent?.account === true;
    const silence = account
      ? ({ known: true, name: null } as const)
      : await silenceAt(
          new URL(sending.on, ctx.url).pathname,
          ctx.locals.services,
        );
    if (silence.known)
      return {
        name: silence.name,
        account,
        why: null,
        status: 503,
        signedOut: false,
      };
    lost.status = 404;
    lost.why =
      "This page isn't here anymore, or you can't see it now, so this wasn't saved.";
  }
  if (lost.status !== 500 && sending.tries === 0) return null;
  return {
    name: null,
    account: false,
    why:
      lost.status === 500
        ? "Something went wrong on our side."
        : stillUnsure(lost.why),
    status: lost.status,
    signedOut: lost.signedOut,
  };
}

/** The page at `to` in answer to a form's post at `from`, whose own answer, if it had one, was `res`. */
async function drawnAt(
  to: string,
  ctx: Parameters<typeof handle>[0],
  next: Parameters<typeof handle>[1],
  from: URL,
  res: Response | null,
): Promise<Response> {
  // A request of its own: the form's body is read by now, and Astro won't rewrite a spent one.
  const page = await next(
    new Request(new URL(to, from), {
      headers: { cookie: ctx.request.headers.get("cookie") ?? "" },
    }),
  );
  // What the save's own answer set still goes to the browser.
  for (const c of res?.headers.getSetCookie() ?? [])
    page.headers.append("set-cookie", c);
  // A refusal for coming too soon still says when to come back.
  const again = res?.headers.get("retry-after");
  if (again !== null && again !== undefined)
    page.headers.set("retry-after", again);
  page.headers.set(
    "x-githost-web-subrequests",
    String(ctx.locals.services.budget.used),
  );
  page.headers.set("cache-control", "private, no-store");
  page.headers.set("x-content-type-options", "nosniff");
  page.headers.set("referrer-policy", "same-origin");
  page.headers.set("x-frame-options", "DENY");
  return page;
}

/**
 * A signed-in page's response, its timing line logged once its body has streamed (timingLine):
 * what a component read while rendering comes after the headers, so only the end has it all.
 * Anyone else's, or anything but a page, as it is.
 */
function timedToTheEnd(
  res: Response,
  ctx: Parameters<Parameters<typeof defineMiddleware>[0]>[0],
  budget: Budget,
): Response {
  const me = ctx.locals.me;
  if (
    me === null ||
    ctx.request.method !== "GET" ||
    res.body === null ||
    !(res.headers.get("content-type") ?? "").startsWith("text/html")
  )
    return res;
  const headersMs = Date.now() - budget.began;
  // Once: at the body's end, or when the viewer gave up on it first (the slowest pages).
  let logged = false;
  const log = (abandoned: boolean, failed = false): void => {
    if (logged) return;
    logged = true;
    // A line that can't be made or written costs the page nothing: it's answered either way.
    try {
      console.log(
        timingLine(
          {
            route: ctx.routePattern,
            status: res.status,
            viewer: { login: me.name, kind: me.kind },
            headersMs,
            doneMs: Date.now() - budget.began,
            ...(abandoned ? { abandoned: true } : {}),
            ...(failed ? { failed: true } : {}),
          },
          budget.took,
        ),
      );
    } catch {
      // Nothing to do: the line is only for reading later.
    }
  };
  // Passed through chunk by chunk, so the end and a viewer's leaving are both seen.
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      // A page that fails while it streams is one to time too: logged, then failed as before.
      const { done, value } = await reader.read().catch((e: unknown) => {
        log(false, true);
        throw forAstrosLog(ctx.routePattern, e);
      });
      if (done) {
        log(false);
        out.close();
      } else out.enqueue(value);
    },
    cancel(reason) {
      log(true);
      return reader.cancel(reason);
    },
  });
  return new Response(body, res);
}

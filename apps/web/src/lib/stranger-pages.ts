// Strangers' repository pages on Workers Caching (docs/contributing/requests.md, Caching). web
// has two entrypoints:
// - the default, uncached: the www redirect, git's paths, and the middleware, which charges every
//   stranger's page view;
// - `Pages`, cache-enabled (config/workers.ts `cached`): Astro again, for a clean signed-out GET
//   of a public repository's page, forwarded with no headers at all, so the render depends on the
//   URL alone, which is the whole cache key.
// Only after repo's visibility beacon says "public" is a page forwarded, so a repository made
// private stops reaching kept pages as soon as its beacon is purged: the pages themselves carry no
// tag and are never purged; their max-age only bounds how fresh a public page is.

/**
 * How long a tier keeps a stranger's copy of a public repository's page (seconds). The beacon is asked
 * before every copy, so a repository made private is gone at once whatever this is. Nothing else clears
 * a copy: a commit removed for good, or a comment deleted, may still be read by a stranger for this long,
 * each address on its own clock. So it stays short until a removal clears the copies too.
 */
export const STRANGER_TTL_S = 5;

/**
 * How long the named cache keeps a stranger's copy of a profile (seconds). It lists repositories, and
 * no beacon is asked about each, so one made private stays listed for as long as this.
 */
export const STRANGER_PROFILE_TTL_S = 5;

/**
 * The header the `Pages` entrypoint sets on the request it renders, which the middleware reads as
 * "a cached render": no charge here (the default entry charged it) and the page marked keepable.
 * The default entry deletes it from every request that arrives, so no client can claim it.
 */
export const RENDER_HEADER = "x-githost-cached-render";

/** What a forward needs: repo's beacon, the cached entrypoint, and the page's Budget. */
export interface StrangerPorts {
  /** Whether repo's visibility beacon says `owner/name` is public (through RepoService). */
  beacon(owner: string, name: string): Promise<boolean>;
  /** The page rendered by `Pages`, from Workers Caching when kept. */
  pages(url: string): Promise<Response>;
  spend(what: string): void;
}

/** `owner/name` of a repository page's path (`/owner/name/…`), or null. */
export function repositoryOf(
  path: string,
): { readonly owner: string; readonly name: string } | null {
  const m = /^\/([^/]+)\/([^/]+)/.exec(path);
  if (m === null) return null;
  const [, owner = "", name = ""] = m;
  return owner === "" || name === "" ? null : { owner, name };
}

/** A web page's file, running in its frame. It's served by how it's asked for (page-frame.ts asksAsFrame), and a
 * forward has no headers to say that. */
const FRAME = /^\/[^/]+\/[^/]+\/frame$/;

/**
 * A stranger's page of a public repository, from `Pages`: the beacon (one call), then the forward
 * (one). Null for a frame, and when the beacon doesn't say public (private, missing, failing): the caller renders
 * here, uncached, and the page's own read decides (a private repository is a 404).
 */
export async function viaPages(
  path: string,
  url: string,
  ports: StrangerPorts,
): Promise<Response | null> {
  const repo = repositoryOf(path);
  if (repo === null || FRAME.test(path)) return null;
  ports.spend("beacon");
  const shown = await ports.beacon(repo.owner, repo.name).catch(() => false);
  if (!shown) return null;
  ports.spend("pages");
  return await ports.pages(url);
}

/** The beacon's JSON, read as "public" only when it says so exactly. */
export async function beaconSays(res: {
  readonly ok: boolean;
  json(): Promise<unknown>;
}): Promise<boolean> {
  if (!res.ok) return false;
  const body: unknown = await res.json();
  return (
    typeof body === "object" &&
    body !== null &&
    Reflect.get(body, "public") === true
  );
}

/**
 * The cache-control a cached render answers with: a 200 HTML page that sets no cookie is kept for
 * STRANGER_TTL_S, unless it says no-store (a commit still being read); anything else (a 404, a redirect, a
 * cookie) never.
 */
export function keptControl(res: Response): string {
  const said = res.headers.get("cache-control") ?? "";
  if (said.includes("no-store")) return said;
  return res.status === 200 &&
    !res.headers.has("set-cookie") &&
    (res.headers.get("content-type") ?? "").startsWith("text/html")
    ? `public, max-age=${String(STRANGER_TTL_S)}`
    : "private, no-store";
}

/** A fetch as the cached entrypoint answers it. */
export interface PagesEntrypoint {
  fetch(request: Request): Promise<Response>;
}

/**
 * `exports.Pages` (cloudflare:workers' exports, read with a check: workers-types types them as {}),
 * or null where the Worker exports none (the page is then rendered here, uncached).
 */
export function pagesEntrypoint(exports: unknown): PagesEntrypoint | null {
  const v: unknown =
    typeof exports === "object" && exports !== null
      ? Reflect.get(exports, "Pages")
      : undefined;
  const stub: unknown =
    typeof v === "function" ? Reflect.apply(v, undefined, [{ props: {} }]) : v;
  const f: unknown =
    (typeof stub === "object" || typeof stub === "function") && stub !== null
      ? Reflect.get(stub, "fetch")
      : undefined;
  if (typeof f !== "function") return null;
  return {
    fetch: async (request) => {
      // A page's redirect (a write asks a stranger to sign in) is the browser's to follow.
      const out: unknown = await Reflect.apply(f, stub, [
        new Request(request, { redirect: "manual" }),
      ]);
      if (!(out instanceof Response))
        throw new Error("Pages answered something other than a Response");
      return out;
    },
  };
}

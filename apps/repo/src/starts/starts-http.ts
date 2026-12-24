// The starts aspect's HTTP surface (auth's, for a session it starts): can() once at the edge, then
// a read of git at the default branch's tip.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { can, canNow, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as StartsConfig from "./starts-config.ts";
import * as StartsDevcontainer from "./starts-devcontainer.ts";
import * as StartsGuide from "./starts-guide.ts";
import * as StartsPull from "./starts-pull.ts";
import { STARTS_ROUTES } from "./starts-routes.ts";
import * as StartsWiki from "./starts-wiki.ts";
import type * as Starts from "./starts.ts";

/**
 * Who reads a guide (GET /starts/guide, auth's only): the caller (can()), or, for auth's claim acting for an account by id (a session's guide
 * read from its queue, session/prepare, where the starter's seal is gone), that account as it stands
 * now (canNow): its owner comes from auth's query (`owner`), auth's word as the claim is, so an
 * agent is judged at its owner's grant. A claim acting for an id says nothing of its owner, so
 * can() alone would refuse every agent.
 */
async function guideReaderOf(
  access: Repo.ContextAccess,
  url: URL,
): Promise<CanAnswer> {
  const c = access.claims;
  if (c?.kind !== "service" || c.acting.kind !== "for")
    return can(access, "contents:read");
  const id = (name: string): number | null => {
    const v = Number(url.searchParams.get(name) ?? "");
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  };
  return canNow(
    access,
    { accountId: c.acting.id, ownerId: id("owner") },
    "contents:read",
  );
}

/**
 * The agent a start is for: the one auth's claim acts for, with its owner and its chain from auth's query, auth's
 * word as the claim is (at most 8 above it, as auth's tree keeps them). The chain matters: an organization's
 * agent with none given holds no role in its organization's repositories (can.ts, reach's `unrooted`).
 */
function startingAgentOf(
  access: Repo.ContextAccess,
  url: URL,
): { readonly actor: Repo.Actor; readonly chain: readonly number[] } {
  const c = access.claims;
  const refused = (message: string): HttpError =>
    new HttpError({ status: 422, type: "validation", message });
  if (c?.kind !== "service" || c.acting.kind !== "for")
    throw refused("auth's claim acts for the agent that starts");
  const owner = Number(url.searchParams.get("owner") ?? "");
  if (!Number.isSafeInteger(owner) || owner <= 0)
    throw refused("owner: an account's id");
  const said = url.searchParams.get("chain") ?? "";
  const chain = said === "" ? [] : said.split(",").map(Number);
  if (
    chain.length > 8 ||
    !chain.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    throw refused("chain: at most 8 accounts' ids, by commas");
  return { actor: { accountId: c.acting.id, ownerId: owner }, chain };
}

/**
 * GET /starts/transcripts?owner=&chain=: whether the agent a goal here is for can read the repository, and how the
 * sessions working toward its goals keep their transcripts, as `.githost/config` says at the default branch's tip
 * (the engine's config, 1).
 */
async function transcripts(
  access: Repo.ContextAccess,
  url: URL,
): Promise<Starts.Transcripts> {
  // auth's last release names no agent, for the minutes it runs beside this one. It goes in 62.
  if (url.searchParams.has("owner")) {
    const { actor, chain } = startingAgentOf(access, url);
    try {
      await canNow(access, actor, "contents:read", {}, chain);
    } catch (error) {
      // No role, or one that's nothing because the person it works for has none here. Any other refusal, such as a
      // suspension's, is the start's own to say.
      if (
        error instanceof HttpError &&
        (error.status === 404 || error.code === "role_required")
      )
        return { opens: false, days: null, error: null };
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
    }
    // Only its owner's repositories say how an agent's transcripts are kept, so nobody else's config is read.
    if (actor.ownerId !== access.context.entity.ownerId)
      return { opens: true, days: null, error: null };
  }
  const { context } = access;
  const tip = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (tip === undefined) return { opens: true, days: null, error: null };
  const config = await StartsConfig.configAt(context, null, tip);
  return {
    opens: true,
    days: StartsConfig.transcriptDaysOf(config),
    error: "error" in config ? config.error : null,
  };
}

async function routeStarts(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    STARTS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  if (route.path === "/starts/pull")
    return json(
      await StartsPull.open(access, await readBody(request), Date.now()),
      201,
    );
  if (route.path === "/starts/pull/:number(\\d+)")
    return json(
      await StartsPull.read(
        access,
        Number(params["number"]),
        url.searchParams.get("role") ?? "",
      ),
    );
  if (route.path === "/starts/transcripts")
    return json(await transcripts(access, url));
  if (route.path === "/starts/roles")
    return json(
      await StartsGuide.roles(access, await can(access, "contents:read")),
    );
  if (route.path === "/starts/setup") {
    const { subject } = await can(access, "contents:read");
    return json(
      await StartsDevcontainer.setup(
        access,
        subject.accountId,
        url.searchParams.get("commit") ?? "",
        url.searchParams.get("path"),
      ),
    );
  }
  // The second is what auth's last release asks, for the minutes it runs beside this one. It goes in 61.
  if (
    route.path === "/starts/unasked" ||
    route.path === "/starts/devcontainer"
  ) {
    const agent = startingAgentOf(access, url);
    const unasked = await StartsDevcontainer.runsUnasked(
      access,
      agent.actor,
      agent.chain,
      url.searchParams.get("path"),
    );
    return json(
      route.path === "/starts/unasked" ? unasked : unasked.devcontainer,
    );
  }
  if (route.path === "/starts/wiki") {
    const agent = startingAgentOf(access, url);
    return json(await StartsWiki.wikiFor(access, agent.actor, agent.chain));
  }
  const reader =
    route.path === "/starts/guide/check"
      ? await can(access, "contents:read")
      : await guideReaderOf(access, url);
  switch (route.path) {
    case "/starts/guide/check":
      await StartsGuide.checkGuide(
        access,
        reader,
        url.searchParams.get("role") ?? "",
      );
      return new Response(null, { status: 204 });
    case "/starts/guide":
      return json(
        await StartsGuide.guide(
          access,
          reader,
          url.searchParams.get("role") ?? "",
        ),
      );
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

export { guideReaderOf, routeStarts };

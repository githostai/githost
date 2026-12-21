// The starts aspect's HTTP surface (auth's, for a session it starts): can() once at the edge, then
// a read of git at the default branch's tip.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { can, canNow, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as StartsConfig from "./starts-config.ts";
import * as StartsDevcontainer from "./starts-devcontainer.ts";
import * as StartsGuide from "./starts-guide.ts";
import { STARTS_ROUTES } from "./starts-routes.ts";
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

/** The agent a start is for, by auth's word as the claim is: its id and its owner's (422 without both). */
function agentParam(url: URL): Repo.Actor {
  const id = (name: string): number => {
    const v = Number(url.searchParams.get(name) ?? "");
    if (!Number.isSafeInteger(v) || v <= 0)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: name + ": an account's id",
      });
    return v;
  };
  return { accountId: id("agent"), ownerId: id("agentOwner") };
}

/**
 * GET /starts/transcripts: how the sessions working toward this repository's goals keep their
 * transcripts, as `.githost/config` says at the default branch's tip (the engine's config, 1). No
 * file's text is answered, so there's no reader to check: the engine reads as the repository.
 */
async function transcripts(
  access: Repo.ContextAccess,
): Promise<Starts.Transcripts> {
  const { context } = access;
  const tip = RefsSql.select(
    context.sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  if (tip === undefined) return { days: null, error: null };
  const config = await StartsConfig.configAt(context, null, tip);
  return {
    days: StartsConfig.transcriptDaysOf(config),
    error: "error" in config ? config.error : null,
  };
}

async function routeStarts(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(STARTS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  if (route.path === "/starts/transcripts")
    return json(await transcripts(access));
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
    case "/starts/devcontainer":
      return json(
        await StartsDevcontainer.devcontainerFor(
          access,
          reader.subject.accountId,
          agentParam(url),
          url.searchParams.get("path"),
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

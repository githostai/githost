// The said aspect's HTTP surface.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, noContent, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can, canEither } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Said from "./said.ts";
import * as SaidNowOps from "./said-now-ops.ts";
import * as SaidOps from "./said-ops.ts";
import { SAID_ROUTES } from "./said-routes.ts";
import * as SaidSql from "./said-sql.ts";

const DEFAULT_LIMIT = 30;

function parseIssue(value: unknown, name: string): Said.Issue | null {
  if (value === null || value === undefined) return null;
  const issue = Parse.record(value);
  return { number: Parse.id(issue["number"], name + ".number") };
}

/** The status's own issue, in another repository. */
function parseFirst(value: unknown): Said.Def["first"] {
  const issue = parseIssue(value, "first");
  if (issue === null) return null;
  const { repoId, repo } = Parse.record(value);
  return {
    repoId: Parse.id(repoId, "first.repoId"),
    repo: Parse.str(repo, "first.repo"),
    ...issue,
  };
}

function parseDef(body: unknown): Said.Def {
  const b = Parse.record(body);
  const issue = parseIssue(b["issue"], "issue");
  const first = parseFirst(b["first"]);
  if (issue === null && first === null)
    Parse.contract("issue, or first: what it names");
  return {
    homeId: Parse.id(b["homeId"], "homeId"),
    statusId: Parse.id(b["statusId"], "statusId"),
    at: Parse.id(b["at"], "at"),
    text: Parse.str(b["text"], "text"),
    issue,
    first,
  };
}

function parseOf(url: URL): Said.Of {
  const q = url.searchParams;
  const number = q.get("number");
  const agentId = q.get("agentId");
  const newest = q.get("newest") === "true";
  if ([number !== null, agentId !== null, newest].filter(Boolean).length > 1)
    Parse.contract("one of number, agentId and newest");
  if (number !== null)
    return { kind: "issue", number: Parse.id(Number(number), "number") };
  if (agentId !== null)
    return { kind: "agent", agentId: Parse.id(Number(agentId), "agentId") };
  return newest ? { kind: "newest" } : { kind: "all" };
}

const refOf = (params: Readonly<Record<string, string>>): Said.Ref => ({
  homeId: Parse.numberParam(params, "homeId"),
  statusId: Parse.numberParam(params, "statusId"),
});

function parseNumbers(url: URL): readonly number[] {
  const numbers = url.searchParams
    .getAll("number")
    .map((n) => Parse.id(Number(n), "number"));
  if (numbers.length < 1 || numbers.length > Said.MAX_ISSUES)
    Parse.contract("number: from 1 to " + String(Said.MAX_ISSUES));
  return numbers;
}

async function routeSaid(
  access: Repo.ContextAccess,
  { request, url }: Routing<Env>,
): Promise<Response> {
  const { route, params } = matchRoute(
    SAID_ROUTES,
    request.method,
    url.pathname,
  );
  const opened = openedOf(access);
  requireAccepted(route, opened);
  const now = Date.now();
  switch (route.method) {
    case "POST": {
      const def = parseDef(await readBody(request));
      const action = SaidOps.writeAction(access.context.sql, def.issue);
      return json(
        await SaidOps.keep(access, await can(access, action), def),
        201,
      );
    }
    case "GET": {
      if (route.path === "/agents/now")
        return json(await SaidNowOps.now(access, now));
      if (route.path === "/statuses/issues") {
        const numbers = parseNumbers(url);
        const since = url.searchParams.get("since");
        const leftSince = url.searchParams.get("leftSince");
        const closing = url.searchParams.get("closing") === "1";
        // What's left after a merge is for whoever may write here, what an agent said for whoever has a role, and what
        // somebody may close goes by their role: only can() says. A public repository answers anybody else as a reader.
        const caller = await canEither(
          access,
          leftSince !== null || since !== null || closing,
        );
        const left =
          leftSince === null
            ? undefined
            : { since: Parse.id(Number(leftSince), "leftSince"), caller };
        return json({
          issues: SaidOps.issues(
            access,
            numbers,
            caller,
            since === null ? undefined : Parse.id(Number(since), "since"),
            left,
            closing,
            left === undefined
              ? new Map()
              : await SaidOps.mergeStates(access, numbers),
          ),
        });
      }
      if (params["statusId"] !== undefined)
        return json(await SaidOps.get(access, refOf(params)));
      const before = url.searchParams.get("before");
      return json(
        await SaidOps.list(access, {
          of: parseOf(url),
          before: before === null ? null : Parse.id(Number(before), "before"),
          limit: Math.min(Parse.queryLimit(url, DEFAULT_LIMIT), Said.MAX_PAGE),
        }),
      );
    }
    case "DELETE": {
      const ref = refOf(params);
      // The agent's home, which judged the removal and empties its own after this.
      if (opened?.iss === "repo") {
        const q = url.searchParams;
        const agentId = Parse.id(Number(q.get("agentId")), "agentId");
        const removed = { by: Parse.id(Number(q.get("by")), "by"), at: now };
        SaidSql.remove(access.context.sql, ref, agentId, removed);
      } else await SaidOps.remove(access, ref, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
  }
}

export { routeSaid };

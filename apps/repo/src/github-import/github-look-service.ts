// `POST /github-look` (RepoService): what GitHub shows of a project somebody means to bring here (githost#1180). It's
// asked before the repository is made, so a wrong name, a token GitHub doesn't take or a project too large is said on the
// form, and leaves nothing behind.
//
// GitHub is asked as a copy asks it: the address is built from the owner and name that repositoryOf has checked, no
// redirect is followed, and without a token githost's own app asks, on the caller's share, an agent's being its owner's. A
// token is used for these questions and kept nowhere.
//
// Bound: 4 subrequests: without a token, 2 (GitHub, through auth, then by itself where githost has no app there); with one,
// 1, and 3 more for a private project, to ask whether the token may read each part of it.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { requireCreateRepository } from "../repo/creator.ts";
import { readJson } from "../repo/repo-service.ts";
import * as AsTheApp from "./as-the-app.ts";
import { requestOf, WHY } from "./github-import-ops.ts";
import type * as GithubLook from "./github-look.ts";
import * as GithubRead from "./github-read.ts";

/** Whoever may make a repository may ask what one would be brought from. */
const CREATE = { iss: ["api", "mcp", "web"], purpose: "create" } as const;

/** A refusal of GitHub's as an error, `github-` and why. */
function refused(why: GithubLook.Refusal): never {
  throw new HttpError({
    status: 422,
    type: `github-${why}`,
    message: WHY[why],
  });
}

async function look(
  asked: GithubLook.Ask,
  send: GithubRead.Send,
  now: number,
): Promise<GithubLook.Look> {
  const { repository, token } = requestOf(asked);
  const got = await GithubRead.readLook(send, repository, token, now);
  if (got.kind === "refused") return refused(got.why);
  if (got.kind === "wait")
    throw new HttpError({
      status: 503,
      type: got.limited ? "github-limit" : "github-down",
      message: "GitHub can't be asked just now",
      retryAfter: Math.max(1, Math.ceil((got.at - now) / 1000)),
    });
  return {
    ...got.look,
    withheld:
      got.look.private && token !== null
        ? await GithubRead.readWithheld(send, repository, token, now)
        : [],
  };
}

async function routeGithubLook(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  if (!isPathEnd(routing.path))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const { acting } = requireService(
    await getAuthClaims(request, { keys, self: "repo" }),
    CREATE,
  );
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" && acting.claims.kind !== "agent")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A project is brought by a person or an agent",
    });
  requireCreateRepository(acting.claims.token);
  const body: unknown = await readJson(request);
  const at = (key: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, key)
      : undefined;
  const asked = { repository: at("repository"), token: at("token") };
  const send: GithubRead.Send =
    requestOf(asked).token === null
      ? AsTheApp.sender(env, acting.claims.owner ?? acting.claims.id)
      : (url, init) => fetch(url, init);
  return Response.json(await look(asked, send, Date.now()));
}

export { look, routeGithubLook };

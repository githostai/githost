// The repo-stands aspect's one route.
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as RepoStandsOps from "./repo-stands-ops.ts";

/** POST /session/repo-stands: a repo/stands message, as the githost-session-moved consumer passes it on. */
async function postStands(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRepoStandsMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A repo/stands message",
    });
  await RepoStandsOps.hear(access, body);
  return new Response(null, { status: 204 });
}

export { postStands };

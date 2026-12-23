// The github aspect's service route: a page of GitHub, asked for as githost's own app, for repo alone.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import type { Caller } from "../route-guard.ts";
import * as GithubPageOps from "./github-page-ops.ts";

/** `POST /service/github/page {url}`: GitHub's answer, on the share of the account repo's claim is for. */
async function postPage(
  env: Env,
  request: Request,
  caller: Caller,
): Promise<Response> {
  const acting =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims.acting
      : undefined;
  if (acting?.kind !== "for")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A page of GitHub is asked for on an account's share",
    });
  const body = await AccountOps.readJson(request);
  const url = AccountOps.isRecord(body) ? body["url"] : undefined;
  return await GithubPageOps.readPage(
    env,
    typeof url === "string" ? url : "",
    acting.id,
  );
}

export { postPage };

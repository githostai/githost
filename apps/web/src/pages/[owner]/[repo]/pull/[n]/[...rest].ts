import type { APIRoute } from "astro";
import { pullAddress } from "../../../../../lib/pull-address";
import { repoParam } from "../../../../../lib/format";

/** GitHub's other addresses under a pull request, sent to ours (lib/pull-address.ts). No calls. */
export const GET: APIRoute = ({ params, url, redirect, rewrite }) => {
  const to = pullAddress(
    repoParam(params),
    params["n"] ?? "",
    params["rest"] ?? "",
    url.searchParams,
  );
  return to === null ? rewrite("/404") : redirect(to, 302);
};

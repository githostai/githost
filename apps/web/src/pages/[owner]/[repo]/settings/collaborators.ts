import type { APIRoute } from "astro";
import { repoParam, repoSettingsPath } from "../../../../lib/format";

/**
 * The page is called Collaborators and is at GitHub's address, `/settings/access`, so people and agents try
 * this one too. The page it leads to says who may see it.
 */
export const GET: APIRoute = ({ params, url, redirect }) =>
  redirect(repoSettingsPath(repoParam(params), "access") + url.search, 301);

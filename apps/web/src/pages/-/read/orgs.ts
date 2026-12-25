// The main menu's organizations, asked for as somebody opens it (lib/menu-orgs.ts), same origin: `GET /-/read/orgs`
// answers a MenuOrgs. No page pays for them otherwise. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (lib/account/orgs.ts myOrgs).
import type { APIRoute } from "astro";
import { myOrgs } from "../../../lib/account/orgs";
import { menuOrgs } from "../../../lib/menu-orgs";

export const GET: APIRoute = async ({ locals }) =>
  new Response(JSON.stringify(menuOrgs(await myOrgs(locals.services))), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

// Who a login box's text names, same origin: `GET /-/read/who?login=<whole login>&org=<id>` answers
// lib/people-box/login-text.ts's Picked, for the line under the box. It's asked about that one account, so
// "Not in harbor yet." is never a guess from a list that stopped short. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (lib/people-box/suggest-people.ts).
import type { APIRoute } from "astro";
import {
  mayBeWhole,
  typedLogin,
  type Picked,
} from "../../../lib/people-box/login-text";
import { whoIs } from "../../../lib/people-box/suggest-people";
import { answered, orgOf } from "../../../lib/people-box/people-read";

export const GET: APIRoute = ({ url, locals }) => {
  const login = typedLogin(url.searchParams.get("login") ?? "");
  return answered(async (): Promise<Picked> =>
    login === undefined || !mayBeWhole(login)
      ? { login: null, agent: false }
      : await whoIs(locals.services, login, orgOf(url)),
  );
};

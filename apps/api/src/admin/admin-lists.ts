// An administrator's instance-wide lists, from the directory D1's primary:
// - `GET /api/admin/repos?limit=&after=`: every repository, one deleted and still restorable
//   included, by itself or with its organization, `[{name, full_name, id, createdAt, deletedAt}]`, by id;
// - `GET /api/admin/export/accounts?limit=&after=`: every person and organization, and every live
//   owned agent as "owner/name" with type "Bot", `[{name, id, type, revoked, createdAt}]`, by login.
// - `GET /api/admin/agents?limit=&after=`: every owned agent, retired ones included, `[{name, id, retired}]`, by id.
//   A full page links the next (`Link: <…>; rel="next"`). Administrators only: a person on their own
//   full credential (adminCaller) whom auth says is one (siteAdmin), so no token is ever an
//   administrator here.
//
// Subrequests: the caller's (the limiter, auth's verify on a miss: ≤ 2), auth's site-admin (1),
// the page's D1 read (1).
import {
  exportAccounts,
  INSTANCE_REPOS_PAGE,
  instanceAgents,
  instanceRepos,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** A page's most, and what a missing or 0 `limit` asks for: main's PAGE. */
const PAGE = 500;

/** `?limit=`: missing or 0 asks for PAGE, past PAGE is PAGE, anything but a whole number is 400. */
function limitOf(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw === "") return PAGE;
  if (!/^\d+$/.test(raw))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "limit must be a whole number",
    });
  const n = Number(raw);
  return n === 0 ? PAGE : Math.min(n, PAGE);
}

/** A page as JSON, linking the next when there is one (`after` set to `next`). */
function pageOf(url: URL, items: readonly unknown[], next: string | undefined) {
  const res = Response.json(items);
  if (next !== undefined) {
    const u = new URL(url);
    u.searchParams.set("after", next);
    res.headers.set("link", `<${u.pathname}${u.search}>; rel="next"`);
  }
  return res;
}

/** `?after=` on a list by id: 0 where it isn't given. */
function afterId(url: URL): number {
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !/^\d+$/.test(after))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be the id a page's link names",
    });
  return after === "" ? 0 : Number(after);
}

/**
 * @route GET /api/admin/repos
 */
async function getInstanceRepos(call: AdminCall): Promise<Response> {
  await siteAdmin(call);
  const url = new URL(call.request.url);
  const page = await instanceRepos(
    call.directory,
    afterId(url),
    Math.min(limitOf(url), INSTANCE_REPOS_PAGE),
  );
  return pageOf(
    url,
    page.items.map((r) => ({
      name: r.fullName,
      full_name: r.fullName,
      id: r.id,
      createdAt: r.createdAt,
      deletedAt: r.deletedAt,
    })),
    page.next === undefined ? undefined : String(page.next),
  );
}

/**
 * @route GET /api/admin/agents
 */
async function getInstanceAgents(call: AdminCall): Promise<Response> {
  await siteAdmin(call);
  const url = new URL(call.request.url);
  const page = await instanceAgents(call.directory, afterId(url), limitOf(url));
  return pageOf(
    url,
    page.items.map((a) => ({ name: a.login, id: a.id, retired: a.retired })),
    page.next === undefined ? undefined : String(page.next),
  );
}

/**
 * @route GET /api/admin/export/accounts
 */
async function getAccountsExport(call: AdminCall): Promise<Response> {
  await siteAdmin(call);
  const url = new URL(call.request.url);
  const page = await exportAccounts(
    call.directory,
    url.searchParams.get("after") ?? "",
    limitOf(url),
  );
  return pageOf(
    url,
    page.items.map((a) => ({
      name: a.login,
      id: a.id,
      type: a.type,
      revoked: a.revoked,
      createdAt: a.createdAt,
    })),
    page.next,
  );
}

export {
  getAccountsExport,
  getInstanceAgents,
  getInstanceRepos,
  limitOf,
  pageOf,
};

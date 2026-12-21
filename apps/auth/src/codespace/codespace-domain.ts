// The codespace aspect's HTTP handlers.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const MAX_LIMIT = 100;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function parseQuery(url: URL): Codespace.Query {
  const get = (name: string) => url.searchParams.get(name) ?? undefined;
  const limit = Number(get("limit") ?? "30");
  if (!AccountOps.isId(limit) || limit > MAX_LIMIT)
    throw invalid("limit: 1 to " + String(MAX_LIMIT));
  const repo = get("repo");
  const repoId = repo === undefined ? null : Number(repo);
  if (repoId !== null && !AccountOps.isId(repoId))
    throw invalid("repo: a repository's id");
  const cursor = get("after");
  const after = cursor === undefined ? null : Codespace.parseCursor(cursor);
  if (after === undefined) throw invalid("after: a page's `next`");
  const waiting = get("waiting") === "1";
  // Each has an index of its own; together, one would read past rows without end.
  if (waiting && repoId !== null)
    throw invalid("waiting: not with repo; ask for one of them");
  return { repoId, waiting, after, limit };
}

/** GET /codespaces. */
function getCodespaces(access: Account.ContextAccess, url: URL): Response {
  return AccountOps.json(CodespaceOps.list(access, parseQuery(url)));
}

/** GET /codespaces/:name. */
function getCodespace(access: Account.ContextAccess, name: string): Response {
  return AccountOps.json(CodespaceOps.requireOwn(access, name));
}

/** POST /codespaces/machine {codespace}. */
async function postMachine(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const id: unknown = Reflect.get(
    Object(await AccountOps.readJson(request)),
    "codespace",
  );
  if (typeof id !== "string" || id === "")
    throw invalid("codespace: one's runner id");
  return AccountOps.json(
    await CodespaceOps.verifyMachine(access, id, Date.now()),
  );
}

/** POST /codespaces/:id/look. */
async function postLook(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await CodespaceToldOps.look(access, id);
  return new Response(null, { status: 204 });
}

export {
  getCodespace as get,
  getCodespaces as list,
  postLook as look,
  postMachine,
};

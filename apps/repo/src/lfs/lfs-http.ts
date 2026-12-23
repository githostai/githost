// The lfs aspect's handlers: every route of LFS_ROUTES. A refusal of the caller is an answer
// (git.ts refusalOf), as git's own routes give, so git-lfs is told what git would be.
import { HttpError } from "@githost/lib/http-error";
import { requireService } from "@githost/lib/claims";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  anonymous,
  GIT_FETCH,
  GIT_PUSH,
  opened,
  refusalOf,
} from "../git/git.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as LfsBorrow from "./lfs-borrow.ts";
import * as LfsOps from "./lfs-ops.ts";
import {
  parseBatch,
  parseLoan,
  parseThrough,
  parseVerify,
} from "./lfs-parse.ts";
import { LFS_ROUTES } from "./lfs-routes.ts";

async function routeLfs(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(LFS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const body = await readBody(request);
  if (route.path === "/lfs/lent")
    return json({ files: LfsBorrow.lend(access.context, parseLoan(body)) });
  const now = Date.now();
  const claims = opened(access);
  /** `ask`, for a caller git itself would serve; else git's refusal of them. */
  const answered = async <T extends object>(
    push: boolean,
    ask: () => Promise<T>,
  ): Promise<Response> => {
    try {
      requireService(claims, push ? GIT_PUSH : GIT_FETCH);
      return json(await ask());
    } catch (error) {
      // A file that isn't here is the file's 404, not the repository's.
      if (error instanceof HttpError && error.type === LfsOps.NO_FILE)
        throw error;
      const refusal = refusalOf(error, anonymous(access));
      if (refusal === undefined) throw error;
      return json(refusal);
    }
  };
  switch (route.path) {
    case "/lfs/batch": {
      const batch = parseBatch(body);
      return await answered(batch.operation === "upload", () =>
        LfsOps.batch(access, batch, now),
      );
    }
    case "/lfs/verify": {
      const asked = parseVerify(body);
      return await answered(true, () => LfsOps.verify(access, asked));
    }
    case "/lfs/read": {
      const { oid } = parseThrough(body);
      return await answered(false, () => LfsOps.read(access, oid));
    }
    case "/lfs/write": {
      const { oid, ref } = parseThrough(body);
      return await answered(true, () => LfsOps.write(access, oid, ref));
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeLfs };

// Whose claims the lfs aspect's reads and writes take: git's, for git-lfs, as a fetch or a push is, and
// for a read, a surface's as well (web, api or mcp showing somebody a file), as its code reads are.
import { requireService } from "@githost/lib/claims";
import { CODE_READ } from "../code/code.ts";
import { GIT_FETCH, GIT_PUSH } from "../git/git.ts";

type Opened = Parameters<typeof requireService>[0];

/** The caller's claims, when they may ask for a push or a read; else an HttpError, as requireService's. */
function requireCaller(
  opened: Opened,
  push: boolean,
): ReturnType<typeof requireService> {
  if (push) return requireService(opened, GIT_PUSH);
  const surface =
    opened?.claims.kind === "service" &&
    opened.claims.purpose === CODE_READ.purpose;
  return requireService(opened, surface ? CODE_READ : GIT_FETCH);
}

export { requireCaller };

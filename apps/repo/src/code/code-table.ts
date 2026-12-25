// The code aspect's route table entries (lib's route-table shape): RepoService's, which the
// surfaces call, and RepoDomain's, which RepoService forwards to. Only the surfaces' code claims
// are accepted.
import { service, type Route } from "@githost/lib/route-table";
import { LISTED_MOST } from "../packs/jobs-table.ts";

const CODE = [service(["api", "mcp", "web"], "code")];

/** RepoService's `/code/:action`: the D1 resolve, RepoDomain, and the engine for a stream. */
const CODE_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    whileStopped: true,
    accepts: CODE,
    subrequests: 7,
    summary:
      "A code read (CodeReadRequest → CodeAnswered | CodeFailed | Refused; a stream's bytes): the directory D1, then RepoDomain /code/:action, which answers a JSON action itself, and beside it who may know of the repository (1: the facts, or its owner's Tenant); a blob's bytes from the code cache (KV `reads`, 1) or from EngineDomain (1), kept when at most 1 MiB (1); an archive's from EngineDomain, piped (built and read back there).",
  },
];

/** RepoDomain's `/code/:action`: can()'s reach, and the engine for a JSON action. */
const CODE_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    whileStopped: true,
    accepts: CODE,
    subrequests: 14,
    summary:
      "A code read, read required: refs resolved by name and Repo state filled in, and the abbreviated ids no ref is named looked up in one EngineDomain call (prefix, 1; forks/lend for a pull's, 1); a JSON action's answer from the code cache (KV `reads`, 1), else from EngineDomain under a code grant (1) and kept (1), or a stream's engine call for RepoService to make. With `pull` naming a pull request whose head is a fork's, the grant borrows the head's packs (forks/lend, 1); a commit read so is first looked for among the pull's own (compare, the same 4 again). With `headRepo` naming another repository of the fork network, a compare's head is that one's branch: its row (1), who asks (can ≤2) and its loan (forks/lend, 1), and the cache isn't used. The front page's four reads of the default branch's latest commit use the repository's own rows in place of the cache: its row read, and written when the engine had to answer (code_front, 1). A search that finds its index behind asks for it: when it was asked (code_index), the pack work due (pack_work) and the step queued, 4 rows (the rows suite's MCP search). One that finds it broken empties it: its segments, at most 8, made garbage, once for each index. In a public repository, a name that's saved work's is unknown, and `branches` leaves it out, for a caller who can't write there (1). A call the engine died with is made once more (repo/engine-cut.ts): ≤2.",
    // The grant names every pack listed, read once since the last write to the list.
    rows: { read: 10 + LISTED_MOST, written: 4 },
  },
];

export { CODE_OBJECT_ROUTES, CODE_SERVICE_ROUTES };

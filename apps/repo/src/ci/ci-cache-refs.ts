// Which refs' caches a run's jobs read and write, by what started it.
import type * as Dispatch from "./ci-dispatch.ts";

/** The ref a run's caches are saved under, and those it reads, in order. */
interface CacheRefs {
  readonly write: string;
  readonly read: readonly string[];
}

/**
 * The refs of a run that `body` made. A pull_request_target's runs at the default branch for anyone's pull: it writes
 * a scope of its pull's own, never the default branch's, which every branch reads. One that another run started
 * (workflow_run) is at the default branch too, whatever that one ran: it has that one's, so what a pull request's or a
 * branch's run could put in a cache never reaches the default branch's by way of it.
 */
function cacheRefs(body: Dispatch.Body, defaultBranch: string): CacheRefs {
  const main = "refs/heads/" + defaultBranch;
  if (body.after !== undefined) {
    const { write, read } = body.after.cache;
    return { write, read: [...new Set([...read, main])] };
  }
  const write =
    body.event === "pull_request_target" && body.pr !== undefined
      ? "refs/pull/" + String(body.pr.number) + "/target"
      : body.ref;
  const read = [write];
  if (body.pr?.baseRef !== undefined)
    read.push("refs/heads/" + body.pr.baseRef);
  read.push(main);
  return { write, read: [...new Set(read)] };
}

export type { CacheRefs };
export { cacheRefs };

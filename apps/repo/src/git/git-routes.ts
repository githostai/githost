// The git aspect's routes in RepoDomain, under `/git/` (ASPECT_ROUTES): what RepoService forwards
// for git, with git's service claim. A refusal is an answer (packs.ts's Refused), sent 200.
//
// - `POST /git/refs` (RefsRequest → RefsResult | Refused): S(git, fetch) for upload-pack, S(git,
//   push) for receive-pack, whose advertisement needs write. ≤ 1 subrequest (can()'s reach).
// - `POST /git/fetch` (FetchHead → FetchPlan, or NDJSON lines to a caller that accepts them, which
//   a full clone waiting for its cover is told it waits by: packs/cover-ops.ts): S(git, fetch) and
//   read; the plan and its pack grant (git-fetch.ts). The wait makes no call, however long. ≤ 1 subrequest (can()'s reach), and one
//   loan for each fork pull head it wants, ≤ MAX_LENT (git-fetch.ts); or for a fork pull's own run,
//   which needs no reach, ≤ 3 (ci-checkout.ts): whether this repository holds the wants no ref is
//   at, the head's loan of its packs, and when that's refused, whether this repository holds the
//   run's commit.
// - `POST /git/still-reads` ({reader} → {reads}): S(repo, git-follow), RepoService's: whether whom a
//   followed clone reads for may still read this repository (follow.ts). ≤ 2 (can()'s reach, an
//   agent's home grant).
// - `POST /git/receive/start` (ReceiveStart → ReceiveStarted) and `POST /git/receive/commit`
//   (ReceiveCommit → ReceiveCommitted): S(git, push), a push's two halves (git-receive.ts). Start ≤ 2 (the
//   reach, the reservation); commit 0 (its settle goes by queue).
//
// Unasked calls: none by its timer, which writes a clone's progress. The wait plans again at most MAX_BUILDS times.
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { borrowedByRun, isJobs } from "../ci/ci-checkout.ts";
import type * as Acts from "../acts/acts.ts";
import type { Env } from "../cloudflare.ts";
import type {
  FetchHead,
  RefsRequest,
  RefsResult,
  Refused,
} from "../packs/packs.ts";
import {
  allows,
  allowsAs,
  can,
  canStill,
  decidingClaims,
  subjectOf,
} from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { isEnded } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as SavedOps from "../refs/saved-ops.ts";
import * as CoverOps from "../packs/cover-ops.ts";
import { LINES } from "./git-lines.ts";
import {
  type FetchPlan,
  type FetchWait,
  type ReceiveCommitted,
  type ReceiveStarted,
  GIT_FETCH,
  GIT_FOLLOW,
  GIT_PUSH,
  RECEIVE_CAPABILITIES,
  anonymous,
  opened,
  refusalOf,
} from "./git.ts";
import { planFetch } from "./git-fetch.ts";
import { commitReceive, stageReceive, startReceive } from "./git-receive.ts";
import * as GitSql from "./git-sql.ts";
import {
  parseFetchHead,
  parseReader,
  parseReceiveCommit,
  parseReceiveStage,
  parseReceiveStart,
  parseRefsRequest,
} from "./git-messages.ts";

const json = (
  body:
    | RefsResult
    | { reads: boolean }
    | FetchPlan
    | ReceiveStarted
    | ReceiveCommitted
    | { uploadId: string },
): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routeGit(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  const [part, end] = nextPathSegment(rest);
  const path = isPathEnd(rest) ? segment : `${segment}/${part}`;
  if (!isPathEnd(rest) && !isPathEnd(end)) return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  switch (path) {
    case "refs":
      return json(
        await refs(access, parseRefsRequest(await readJson(routing.request))),
      );
    case "fetch": {
      const head = parseFetchHead(await readJson(routing.request));
      const lines = takesLines(routing.request);
      const planned = await fetchPlan(access, head, lines);
      if ("wait" in planned) return waitLines(access, head, planned);
      return lines ? linesOf(planned) : json(planned);
    }
    case "still-reads":
      requireService(opened(access), GIT_FOLLOW);
      return json({
        reads: await stillReads(
          access,
          parseReader(await readJson(routing.request)),
        ),
      });
    case "receive/start":
      return json(
        await startReceive(
          access,
          parseReceiveStart(await readJson(routing.request)),
        ),
      );
    case "receive/stage":
      return json(
        await stageReceive(
          access,
          parseReceiveStage(await readJson(routing.request)),
        ),
      );
    case "receive/commit":
      return json(
        await commitReceive(
          access,
          parseReceiveCommit(await readJson(routing.request)),
        ),
      );
    default:
      return notFound();
  }
}

/** Whether `reader`, whom a fetch was planned for, may still read here, as their account stands now. */
async function stillReads(
  access: Repo.ContextAccess,
  reader: Acts.Def,
): Promise<boolean> {
  try {
    await canStill(access, reader, "contents:read");
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

/** A fetch's plan: read is required, and the grant names whom it serves. */
async function fetchPlan(
  access: Repo.ContextAccess,
  head: FetchHead,
  canWait: boolean,
): Promise<FetchPlan | FetchWait> {
  let reader: Acts.Def | null;
  try {
    requireService(opened(access), GIT_FETCH);
    const act = await allowsAs(access, "contents:read");
    // A job reads by its run's token, which no account stands for later (canStill).
    reader = isJobs(access) ? null : act;
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  let borrowed: readonly string[];
  try {
    borrowed = await borrowedByRun(access, head.wants);
  } catch (error) {
    // The head lends nothing now (its author can't read it any longer): git says why.
    if (error instanceof HttpError && error.status === 422)
      return { error: error.message };
    throw error;
  }
  return await planFetch(
    access.context,
    head,
    subjectOf(access).accountId,
    borrowed,
    canWait,
    // A job's fork commits are its run's alone (ci-checkout.ts): a pull_request_target job's never.
    !isJobs(access),
    reader,
  );
}

/**
 * The fetch answer as NDJSON lines (`accept: application/x-githost-lines`): RepoService's, which
 * relays them. Without a wait, one line, the plan. With one (a full clone waiting for its cover):
 * `{wait: {stream}}` at once, whose negotiation and packfile section git can send now; then a
 * `{progress}` line at once and every PROGRESS_MS after; then the plan, whose stream is the wait's, or `{error}`.
 */

/** How often a waiting clone is told it still waits. */
const PROGRESS_MS = 5_000;

/** Covers one clone waits for at most: past it the repository moves faster than one is built. */
const MAX_BUILDS = 2;

const takesLines = (request: Request): boolean =>
  request.headers.get("accept")?.includes(LINES) === true;

const encoder = new TextEncoder();

function linesOf(plan: FetchPlan): Response {
  return new Response(JSON.stringify(plan) + "\n", {
    headers: { "Content-Type": LINES },
  });
}

/**
 * A full clone that waits for its cover: the negotiation at once, progress while the cover job
 * runs, then the plan that streams it. The wait makes no call: the cover's swap wakes it
 * (CoverOps.wait), and its plan is the cover's, read here. A client that goes stops it.
 */
function waitLines(
  access: Repo.ContextAccess,
  head: FetchHead,
  first: FetchWait,
): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const gone = new AbortController();
  const put = async (line: unknown): Promise<void> => {
    try {
      await writer.write(encoder.encode(JSON.stringify(line) + "\n"));
    } catch {
      gone.abort();
    }
  };
  const { sql } = access.context;
  const forId = subjectOf(access).accountId;
  const started = Date.now();
  // Read through a call: the loop's own test would narrow it for the TypeScript checker.
  const isGone = (): boolean => gone.signal.aborted;
  const run = async (): Promise<void> => {
    // With its follow, when the cover is built as a flight: RepoService then follows it and reads
    // no more of these lines.
    await put({
      wait: {
        stream: first.wait.stream,
        ...(first.wait.follow === undefined
          ? {}
          : { follow: first.wait.follow }),
      },
    });
    await put({
      progress: "githost: building one pack for this repository's clones\n",
    });
    let jobId = first.wait.jobId;
    for (let builds = 1; !isGone(); builds++) {
      if (!CoverOps.ended(sql, jobId)) {
        const tick = setInterval(() => {
          const s = Math.round((Date.now() - started) / 1000);
          void put({
            progress: `githost: building one pack for this repository's clones, ${String(s)} s so far\r`,
          });
        }, PROGRESS_MS);
        try {
          await CoverOps.wait(jobId, gone.signal);
        } finally {
          clearInterval(tick);
        }
      }
      if (isGone()) return;
      // The cover couldn't be built, or refs moved past the builds one clone waits for (a
      // repository pushed to all the time): the engine builds this clone's pack, as it does for a
      // clone no cover serves. Its negotiation is the one already sent (a full clone's), so only
      // its pack follows (git-service.ts builtPack).
      const failed = CoverOps.failure(sql, jobId);
      const plan = await planFetch(
        access.context,
        head,
        forId,
        [],
        failed === undefined && builds < MAX_BUILDS,
        false,
        first.wait.reader,
      );
      if ("wait" in plan) {
        jobId = plan.wait.jobId;
        continue;
      }
      if ("engine" in plan)
        await put({
          progress:
            failed === undefined
              ? "githost: this repository moved on while its clone pack was built; building this clone's pack instead\n"
              : `githost: the clone pack couldn't be built (${failed}); building this clone's pack instead\n`,
        });
      await put(
        ("stream" in plan && plan.concat !== null) ||
          "engine" in plan ||
          "refused" in plan ||
          "error" in plan
          ? plan
          : {
              error:
                "githost: no pack could be planned for this clone; try again",
            },
      );
      return;
    }
  };
  void run()
    .catch((error: unknown) =>
      put({
        error: `githost: ${error instanceof Error ? error.message : String(error)}`,
      }),
    )
    .finally(() => {
      void writer.close().catch(() => undefined);
    });
  return new Response(readable, { headers: { "Content-Type": LINES } });
}

/**
 * The advertisement: the refs a client sees, HEAD, and what repo adds to git's capabilities. A push
 * isn't told of pull requests' heads, as GitHub hides them from one: it can't write them, and there's
 * one for every pull request there has been. It is told of the default branch's earlier tips, so a
 * clone that's behind sends only what's new.
 */
async function refs(
  access: Repo.ContextAccess,
  req: RefsRequest,
): Promise<RefsResult | Refused> {
  const push = req.service === "receive-pack";
  let asMaintainer = false;
  try {
    requireService(opened(access), push ? GIT_PUSH : GIT_FETCH);
    if (push) {
      const answer = await can(access, "contents:write", {
        namesRefs: true,
        maintainers: true,
      });
      asMaintainer = answer.through !== null;
    } else await allows(access, "contents:read");
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  const { sql, entity } = access.context;
  // git signs in only once it's challenged, which a public repository never does. So a signed-out read
  // that names saved work is, whether or not it's there: whoever can write here then gets it by name.
  if (
    !push &&
    entity.visibility === "public" &&
    anonymous(access) &&
    req.refPrefixes?.some(isEnded) === true
  )
    return { refused: "auth", message: "authentication required" };
  const target = "refs/heads/" + entity.defaultBranch;
  const open = entity.visibility === "public";
  // A codespace's keep (can.ts keepRole) pushes for someone who can no longer read here: it's shown the
  // tips as `.have` lines, so its push leaves out what they hold, and not one name.
  if (push && keeps(access)) {
    const oids = new Set([
      ...RefsSql.selectForPush(sql, open).map((r) => r.oid),
      ...RefsSql.selectEarlierTips(sql, target),
    ]);
    return {
      head: { target, oid: null },
      refs: [...oids].map((oid) => ({ name: ".have", oid })),
      capabilities: [...RECEIVE_CAPABILITIES],
    };
  }
  return {
    head: { target, oid: RefsSql.select(sql, target)?.oid ?? null },
    refs: push
      ? // Saved work is shown to those who may write here, which a pull request's maintainer may not.
        [
          ...RefsSql.selectForPush(sql, open || asMaintainer).map(
            ({ name, oid, peeled }) =>
              req.peel && peeled !== null
                ? { name, oid, peeled }
                : { name, oid },
          ),
          // Commits git may leave out of what it sends, though no ref is at them (GitHub's way too, for
          // a fork's parent).
          ...RefsSql.selectEarlierTips(sql, target).map((oid) => ({
            name: ".have",
            oid,
          })),
        ]
      : GitSql.selectAdvertised(
          sql,
          entity.repoId,
          req.refPrefixes,
          req.peel,
          true,
          await SavedOps.hidesSaved(access),
        ),
    capabilities: push ? [...RECEIVE_CAPABILITIES] : [],
  };
}

/** Whether the push is a codespace's keep's (claims' credential "keep"). */
function keeps(access: Repo.ContextAccess): boolean {
  const c = decidingClaims(access.claims);
  return (
    c !== undefined &&
    (c.kind === "user" || c.kind === "agent") &&
    c.credential.kind === "keep"
  );
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export { routeGit };

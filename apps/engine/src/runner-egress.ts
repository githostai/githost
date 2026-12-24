// JobEgress: the way to githost from a Container with one CI job in it (job-domain.ts; docs/using/ci.md,
// "One address for githost's own calls"). Its image calls http://gateway.internal, which JobDomain
// intercepts for this, with the job it serves in the props. What the runner itself calls
// (crates/runner gateway.rs and git.rs) goes on to RUNNER_GATEWAY, the instance's public origin, and
// nothing else does. The job reaches the rest of the world, githost's public address included, over
// the internet, with whatever its own token allows there:
//   /api/runner/ci/jobs/<its repository>/<its job>[/…]   its reports, logs, artifacts and caches
//   POST /<owner>/<name>/git-upload-pack                 its checkout, on the token it was given
// A call home is rebuilt here from its parts, and carries a credential made here for this one call (a
// report claim, good for a minute), in place of whatever the Container sent. So the job, root in
// there, never holds what its reports are trusted by, and can't report for another.
//
// At most two subrequests a request: the call itself, both ways streamed (a redirect is handed back,
// never followed), and, when it was one of the job's own and githost accepted it, telling JobDomain,
// which keeps the Container from being stopped as idle while the job runs (runner-start.ts
// RUNNER_IDLE_MS). So does the job's own report answered that githost is away (`AWAY`), which isn't the
// job being idle. Nothing else counts. A job's code can call this address too: were a refused call or
// a public repository's checkout enough, a process it left behind could keep its machine for ever.
// A body of the job's own calls states its sha256 (Content-Digest), or is refused, and is checked as it
// streams: one that arrived changed (githost/githost#423) fails before its end, so githost keeps none of
// it, and the runner is answered 502 and sends it again. A checkout's is git's, which states none.
//
// Once the job is over githost refuses its calls, so its Container is no longer heard and stops, were
// nothing else to stop it.
import { failureLine } from "@githost/lib/failure-line";
import { CONTENT_DIGEST, sha256OfDigest } from "@githost/lib/content-digest";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** The host a runner calls: its image's `--gateway` (crates/runner/Dockerfile). */
const RUNNER_EGRESS_HOST = "gateway.internal";

/**
 * The request headers passed on, all a runner sends. What a job adds (a cookie, another credential,
 * a forwarding header) stays here.
 */
const HEADERS = [
  "accept",
  "authorization",
  "content-length",
  "content-type",
  "range",
  "user-agent",
  "x-githost-upload-id",
] as const;

/** The methods a job's own calls have. api's routes say which there are. */
const CI_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT"]);
/** What may follow a job's own address: the same plain segments, and none at all for its report. */
const OWN = /^(?:\/[A-Za-z0-9-]+)*$/;
const FETCH = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/git-upload-pack$/;

/**
 * From here up, an answer says githost couldn't be reached (502, 503, 504, Cloudflare's own 52x). A 500
 * is a call it failed on, which what's in the call might bring about.
 */
const AWAY = 502;

/** A call that isn't sent on, and why: 403 for one that isn't a job's own. */
async function refuse(
  req: Request,
  message: string,
  status = 403,
): Promise<Response> {
  await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status, type: "runner-egress", message }),
  );
}

/** A body as it's sent on, and why it failed once it's known to have arrived changed. */
interface PassedBody {
  readonly stream: ReadableStream<Uint8Array> | null;
  readonly changed: () => Error | undefined;
}

/** checkedBody (@githost/lib/checked-body), which needs the Workers runtime: index.ts gives it. */
type Check = (
  body: ReadableStream<Uint8Array>,
  stated: { size: number; sha256: string },
) => PassedBody;

/** `req`'s body, checked against the sha256 it states, or why it can't be. */
function bodyOf(
  req: Request,
  check: Check,
): PassedBody | { status: number; why: string } {
  if (req.body === null) return { stream: null, changed: () => undefined };
  const digest = req.headers.get(CONTENT_DIGEST);
  if (digest === null)
    return {
      status: 400,
      why: "this body has no Content-Digest, so githost can't tell whether it arrived whole: send its sha256 (sha-256=:<base64>:)",
    };
  const sha256 = sha256OfDigest(digest);
  if (sha256 === undefined)
    return {
      status: 400,
      why: "a body's Content-Digest states its sha256 (sha-256=:<base64>:)",
    };
  const length = req.headers.get("content-length");
  if (length === null || !/^\d{1,15}$/.test(length))
    return {
      status: 411,
      why: "a body that states its digest states its length too",
    };
  return check(req.body, { size: Number(length), sha256 });
}

/** `req` as it's sent on with `body`: to `path` at `gateway`, with the headers a runner sends and no others. */
function passedOn(
  req: Request,
  body: ReadableStream<Uint8Array> | null,
  to: { gateway: string; path: string; authorization?: string | undefined },
): Request {
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (to.authorization !== undefined)
    headers.set("authorization", to.authorization);
  return new Request(new URL(to.path, to.gateway), {
    method: req.method,
    headers,
    body,
    redirect: "manual",
  });
}

/** Tell a Container's object that it was heard. It never costs the runner its answer: the next call says it again. */
async function said(heard: Promise<void>): Promise<void> {
  try {
    await heard;
  } catch (e) {
    console.error(failureLine("runner egress", e));
  }
}

/** The answer to a body that arrived changed, which the runner sends again: both hashes, and nothing of the body. */
function resend(req: Request, rest: string, changed: Error): Response {
  console.warn(failureLine(`runner egress: ${req.method} ${rest}`, changed));
  return toHttpErrorResponse(
    new HttpError({
      status: 502,
      type: "runner-egress",
      message: changed.message,
    }),
  );
}

/** The job a Container has to itself. */
interface EgressJob {
  readonly repoId: number;
  readonly jobId: number;
}

/** What follows `job`'s own address in `path`, or undefined when it's another's or no job's. */
function ownCall(path: string, job: EgressJob): string | undefined {
  const own =
    "/api/runner/ci/jobs/" + String(job.repoId) + "/" + String(job.jobId);
  if (!path.startsWith(own)) return undefined;
  const rest = path.slice(own.length);
  return OWN.test(rest) ? rest : undefined;
}

/**
 * The call out of a Container that has `job` to itself: its own calls home under a credential `mint`
 * makes for this call, and its checkout, on the token the job itself was given.
 */
async function jobEgress(
  req: Request,
  to: {
    job: EgressJob | undefined;
    gateway: string;
    /** The job's report claims, for a minute. */
    mint: (job: EgressJob) => Promise<string>;
    /** The job made a call of its own, and githost accepted it, or was away when the job reported. */
    heard: (job: EgressJob) => Promise<void>;
    send: (req: Request) => Promise<Response>;
    check: Check;
  },
): Promise<Response> {
  const url = new URL(req.url);
  const { job } = to;
  // `OWN` and `FETCH` take no percent-encoding and no empty segment, and parsing has resolved any dots:
  // what's matched here is what the origin routes by.
  if (job !== undefined && url.hostname === RUNNER_EGRESS_HOST) {
    if (req.method === "POST" && url.search === "" && FETCH.test(url.pathname))
      return to.send(
        passedOn(req, req.body, { gateway: to.gateway, path: url.pathname }),
      );
    const rest = ownCall(url.pathname, job);
    // No call of a job's has a query, so one that has isn't a job's.
    if (rest !== undefined && url.search === "" && CI_METHODS.has(req.method)) {
      const body = bodyOf(req, to.check);
      if ("why" in body) return refuse(req, body.why, body.status);
      const call = passedOn(req, body.stream, {
        gateway: to.gateway,
        path:
          "/api/runner/ci/jobs/" +
          String(job.repoId) +
          "/" +
          String(job.jobId) +
          rest,
        authorization: "Bearer " + (await to.mint(job)),
      });
      let answer: Response;
      try {
        answer = await to.send(call);
      } catch (e) {
        // The call fails with its body: what's said is why the body did.
        const changed = body.changed();
        if (changed === undefined) throw e;
        return resend(req, rest, changed);
      }
      const changed = body.changed();
      if (changed !== undefined) {
        // githost's answer to a body cut short, whatever it was.
        await answer.body?.cancel();
        return resend(req, rest, changed);
      }
      if (answer.ok || (rest === "" && answer.status >= AWAY))
        await said(to.heard(job));
      return answer;
    }
  }
  return refuse(
    req,
    "gateway.internal takes only this job's own reports and its checkout; call githost by its public address",
  );
}

export type { EgressJob };
export { RUNNER_EGRESS_HOST, jobEgress };

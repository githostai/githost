// POST /api/runner/ci/take {repoId, jobId}: a person's computer takes a workflow job its queue handed it
// (githost#463; docs/contributing/ci-runner.md, "A job on a person's computer"). The queue hands githostd
// only the job's id, so its secrets never wait in a queue; here, on the computer's own credential, the
// repository's object checks the job was sent to this computer and opens them. One subrequest past
// verify: the repository's object, on the runner's seal.
//
// → 200 the job, as crates/runner one.rs JobReq takes it, with its report claims; 403 a job sent to
//   another computer; 409 one that's over or no longer waits to be taken; 422 a body that isn't
//   {repoId, jobId}.
import type { CollabAccess } from "@githost/repo/issues-client";
import * as CiComputersClient from "@githost/repo/ci-computers-client";
import { HttpError } from "@githost/lib/http-error";

/** What take needs of the protocol's call: the repository's namespace, and the request. */
interface TakeCall {
  readonly env: { readonly RepoDomain: CollabAccess["RepoDomain"] };
  readonly request: Request;
}

/** The computer, as verify answered for its credential. */
interface TakeWho {
  readonly seal: string;
}

const invalid = (): HttpError =>
  new HttpError({
    status: 422,
    type: "runner",
    message:
      "a take is {repoId, jobId}: the repository's id as a string, and the job's number",
  });

async function ciTake(call: TakeCall, who: TakeWho): Promise<Response> {
  let body: unknown;
  try {
    body = await call.request.json();
  } catch {
    throw invalid();
  }
  if (typeof body !== "object" || body === null) throw invalid();
  const repoId: unknown = Reflect.get(body, "repoId");
  const jobId: unknown = Reflect.get(body, "jobId");
  if (
    typeof repoId !== "string" ||
    !/^\d{1,15}$/.test(repoId) ||
    typeof jobId !== "number" ||
    !Number.isSafeInteger(jobId) ||
    jobId < 1
  )
    throw invalid();
  const job = await CiComputersClient.take(
    { RepoDomain: call.env.RepoDomain, token: who.seal },
    { repoId: Number(repoId) },
    jobId,
  );
  return new Response(JSON.stringify(job), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export { ciTake };

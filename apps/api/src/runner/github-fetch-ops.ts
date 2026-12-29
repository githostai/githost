// What the engine's door to GitHub asks before each call it lets through (apps/engine github-door.ts, githost#1180),
// on its `github-fetch` claim, with aud [api, repo]:
//
//   POST /api/runner/github-fetch   {repoId, jobId} → GithubCodeOps.Door, the repository's own answer: whether that fetch
//     still goes on, for which project, and the person's token sealed to the door.
//
// The engine has no binding to repo, so it asks here, as it does about saved keys (key-ops.ts). api opens the claim only
// to refuse a stranger before any call. The repository opens it again and decides. 1 call.
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { textWithin } from "@githost/lib/body-within";
import { HttpError } from "@githost/lib/http-error";
import * as GithubImportClient from "@githost/repo/github-import-client";
import type { Bindings } from "../cloudflare.ts";

/** Two ids. */
const MAX_QUESTION = 1024;

const contract = (message: string): HttpError =>
  new HttpError({ status: 400, type: "contract", message });

async function questionOf(
  request: Request,
): Promise<{ readonly repoId: number; readonly jobId: string }> {
  const text = await textWithin(request, MAX_QUESTION, {
    status: 413,
    type: "too-large",
    message: "A question about a fetch is two ids",
  });
  let asked: unknown;
  try {
    asked = JSON.parse(text ?? "null");
  } catch {
    throw contract("The body is not JSON");
  }
  const repoId: unknown = Reflect.get(Object(asked), "repoId");
  const jobId: unknown = Reflect.get(Object(asked), "jobId");
  if (
    typeof repoId !== "number" ||
    !Number.isSafeInteger(repoId) ||
    repoId <= 0 ||
    typeof jobId !== "string"
  )
    throw contract("repoId and jobId");
  return { repoId, jobId };
}

async function postGithubFetch({
  env,
  request,
}: {
  readonly env: Bindings;
  readonly request: Request;
}): Promise<Response> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireService(await getAuthClaims(request, { keys, self: "api" }), {
    iss: ["engine"],
    purpose: "github-fetch",
  });
  const { repoId, jobId } = await questionOf(request);
  const token = (request.headers.get("authorization") ?? "").slice(
    "Bearer ".length,
  );
  const answer = await GithubImportClient.door(
    { RepoDomain: env.RepoDomain, token },
    repoId,
    jobId,
  );
  return Response.json(answer, { headers: { "Cache-Control": "no-store" } });
}

export { postGithubFetch };

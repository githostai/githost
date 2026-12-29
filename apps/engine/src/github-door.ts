// The way out to GitHub for a repository's engine while it fetches a project's code (crates/engine fetch.rs,
// githost#1180). The Container has no internet. EngineDomain sends its calls to github.com here for as long as the job
// runs, and this lets two of them through, for the one project the repository's copy names:
//
//   GET  /<owner>/<name>.git/info/refs?service=git-upload-pack
//   POST /<owner>/<name>.git/git-upload-pack
//
// - **The repository is asked on each call** whether this fetch still goes on, and for which project. A copy that was
//   stopped, a repository deleted, or somebody who may no longer copy into it ends the next call.
// - **The address is built from the repository's answer,** never from what the Container asked for: a call for anything
//   else is refused.
// - **The Container never holds a token.** Where a person gave one, it comes sealed with the answer, is opened here and
//   added to the call. Without one, the call carries no credential, so it reads only what anybody may.
// - **A redirect is never followed.** Of any answer but a 200, the Container is told only its status, and of a 200 its
//   kind and body. So nothing GitHub says about the token reaches it, and the pack, somebody else's bytes, isn't searched.
//
// Subrequests: 2, the question and the call.
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { failureLine } from "@githost/lib/failure-line";
import { openBox } from "@githost/lib/sealed-box";
import type * as AgentGithost from "./agent-githost.ts";
import * as Door from "./door.ts";

const HOST = "github.com";

/** Whose fetch it is: EngineDomain's word, from the repository's job. */
interface GithubDoorProps {
  readonly repoId: number;
  readonly jobId: string;
}

/** The repository's answer (repo's github-import, GithubImport.DoorAnswer). */
type GithubDoorAnswer =
  | { readonly may: false }
  | {
      readonly may: true;
      /** `owner/name`. */
      readonly repository: string;
      /** The person's GitHub token, sealed to this Worker for this fetch; null: they gave none. */
      readonly box: string | null;
    };

interface GithubDoor extends GithubDoorProps {
  readonly ask: () => Promise<GithubDoorAnswer>;
  /** What opens the token (KEYS_PRIVATE_KEYS). */
  readonly opens: string | undefined;
  readonly send: Door.Send;
}

/** What the token is sealed for: this repository's fetch, and this one alone. Repo's seal says the same. */
const boxContext = ({ repoId, jobId }: GithubDoorProps): string =>
  `github-fetch/r${String(repoId)}/${jobId}`;

/** The two calls, by what follows the project's address. */
const CALLS = [
  { method: "GET", end: "/info/refs", search: "?service=git-upload-pack" },
  { method: "POST", end: "/git-upload-pack", search: "" },
] as const;

/** Each part a name, never "." or "..". */
const REPOSITORY =
  /^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

const HEADERS = ["accept", "content-type", "git-protocol", "user-agent"];

const escaped = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

async function refused(request: Request, status: number): Promise<Response> {
  await request.body?.cancel();
  return new Response("githost: this call doesn't go to GitHub", { status });
}

async function githubDoor(
  request: Request,
  door: GithubDoor,
): Promise<Response> {
  const url = new URL(request.url);
  const call = CALLS.find(
    (c) =>
      c.method === request.method &&
      url.pathname.endsWith(c.end) &&
      url.search === c.search,
  );
  if (url.host !== HOST || call === undefined)
    return await refused(request, 403);
  let answer: GithubDoorAnswer;
  try {
    answer = await door.ask();
  } catch (error) {
    console.error(
      failureLine(`github-door: may r${String(door.repoId)} fetch`, error),
    );
    return await refused(request, 503);
  }
  if (!answer.may || !REPOSITORY.test(answer.repository))
    return await refused(request, 403);
  const path = `/${answer.repository}.git${call.end}`;
  if (url.pathname !== path) return await refused(request, 403);
  const token =
    answer.box === null
      ? null
      : await openBox(door.opens ?? "", boxContext(door), answer.box);
  // Never sent without it instead: what a stranger reads may be another project than the one meant.
  if (token === undefined) return await refused(request, 503);
  const got = await Door.passOn(
    {
      origin: `https://${HOST}`,
      calls: [[call.method, new RegExp(`^${escaped(path)}$`)]],
      headers: HEADERS,
    },
    request,
    {
      who: `the fetch into repository ${String(door.repoId)}`,
      path,
      search: call.search,
      add: {
        "accept-encoding": "identity",
        ...(token === null
          ? {}
          : { authorization: `Basic ${btoa(`x-access-token:${token}`)}` }),
      },
      using: token === null ? "nothing" : "a person's GitHub token",
      hide: [],
    },
    door.send,
  );
  if (got.status === 200)
    return new Response(got.body, {
      headers: {
        "content-type":
          got.headers.get("content-type") ?? "application/octet-stream",
      },
    });
  await got.body?.cancel();
  return new Response(null, { status: got.status });
}

/** Asks the repository, through api, on the engine's claim for this alone. One call. */
async function ask(
  githost: Pick<AgentGithost.Githost, "origin" | "serviceKeys" | "send">,
  { repoId, jobId }: GithubDoorProps,
): Promise<GithubDoorAnswer> {
  const now = Date.now();
  const claim = await signClaims(
    await importSigningKey(githost.serviceKeys, {
      iss: "engine",
      ring: "service",
    }),
    {
      sub: { kind: "service", purpose: "github-fetch", anonymous: true },
      aud: ["api", "repo"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
  const response = await githost.send(
    new Request(new URL("/api/runner/github-fetch", githost.origin), {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify({ repoId, jobId }),
      redirect: "manual",
    }),
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("/api/runner/github-fetch: " + String(response.status));
  }
  return answerOf(await response.json());
}

function answerOf(v: unknown): GithubDoorAnswer {
  const get = (name: string): unknown => Reflect.get(Object(v), name);
  if (get("may") === false) return { may: false };
  const repository = get("repository");
  const box = get("box");
  if (
    get("may") !== true ||
    typeof repository !== "string" ||
    (box !== null && typeof box !== "string")
  )
    throw new Error("/api/runner/github-fetch: an answer of no known form");
  return { may: true, repository, box };
}

export type {
  GithubDoor as Door,
  GithubDoorAnswer as Answer,
  GithubDoorProps as Props,
};
export { ask, boxContext, githubDoor, HOST, REPOSITORY };

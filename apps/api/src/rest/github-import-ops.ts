// The copy of a GitHub repository's issues made here (Repo's `/github-import`, githost#605): begun or gone on
// with, seen, and stopped. Repo decides who may, asks GitHub, and says what it refused.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as GithubImport from "@githost/repo/github-import";
import * as GithubImportClient from "@githost/repo/github-import-client";
import { signedIn } from "@githost/rest/names";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A body's text field; undefined when it's left out, or isn't text. */
function field(body: unknown, name: string): string | undefined {
  const v: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  return typeof v === "string" ? v : undefined;
}

const startOf = (body: unknown): GithubImport.Start => ({
  repository: field(body, "repository") ?? "",
  token: field(body, "token"),
  older:
    typeof body === "object" &&
    body !== null &&
    Reflect.get(body, "older") === true,
});

/**
 * @route /api/repos/:owner/:repo/github-import
 */
async function routeGithubImport(
  call: RestCall,
  method: string,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  if (rest.length > 0) return notFound();
  const deps = await depsOf(call, WRITE_METER);
  if (method !== "GET") signedIn(deps);
  const repoId = (await repoByName(deps.directory, owner, repo))?.id;
  if (repoId === undefined) return notFound();
  switch (method) {
    case "GET":
      return json(await GithubImportClient.view(deps.collab, repoId));
    case "POST":
      return json(
        await GithubImportClient.start(
          deps.collab,
          repoId,
          startOf(await bodyOf(call.request)),
        ),
        202,
      );
    case "DELETE":
      return json(await GithubImportClient.stop(deps.collab, repoId));
    default:
      throw new HttpError({
        status: 405,
        type: "method-not-allowed",
        message: "Method Not Allowed",
      });
  }
}

export { routeGithubImport };

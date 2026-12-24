// What the release form's script asks as it attaches a file (githost/githost#313): an upload begun,
// its parts, and its end, on repo's releases client as the signed-in person. A refusal is said in
// words the form can show.
//
// Bounds, in subrequests: the repository (2), then one call.
import { failureLine } from "@githost/lib/failure-line";
import type { APIContext } from "astro";
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../../cloudflare";
import { repoParam } from "../format";
import { readRepo } from "./read";

interface Access {
  readonly RepoService: Env["RepoService"];
  readonly RepoDomain: Env["RepoDomain"];
  readonly token: string;
}

export const said = (status: number, message: string): Response =>
  Response.json({ message }, { status });

const WORDS: ReadonlyMap<string, string> = new Map([
  ["already_exists", "a file with this name is already on the release."],
  ["Not Found", "the release is gone, or you can't change it anymore."],
]);

/** `call`'s answer as JSON, on the repository the path names; its refusal as `{message}`. */
export async function answerFile(
  { params, locals }: APIContext,
  what: string,
  call: (access: Access, repoId: number) => Promise<unknown>,
): Promise<Response> {
  const s = locals.services;
  try {
    const repo = await readRepo(s, repoParam(params));
    if (repo.moved)
      return said(409, "the repository has moved. Open it again.");
    const { RepoService, RepoDomain } = await s.env();
    const answer = await s.withSeal((on) => {
      if (on === null)
        throw new HttpError({
          status: 401,
          message: "you're signed out. Sign in in another tab, then try again.",
        });
      s.budget.spend(what);
      return call({ RepoService, RepoDomain, token: on }, repo.repoId);
    });
    return Response.json(answer ?? {});
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return said(e.status, WORDS.get(e.message) ?? e.message);
    console.error(failureLine(`release files: ${what} failed`, e));
    return said(502, "it didn't upload.");
  }
}

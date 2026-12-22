import { HttpError } from "@githost/lib/http-error";
import * as TemplatesClient from "@githost/repo/templates-client";
import type { APIRoute } from "astro";
import { after, failure } from "../../../lib/collab-forms";
import { formText } from "../../../lib/form";
import { repoParam, repoPath } from "../../../lib/format";
import { onRepo } from "../../../lib/repo/collab";
import { readRepo } from "../../../lib/repo/read";

/**
 * From a new repository whose template's files are coming or didn't arrive (RepoStarting.astro): try
 * again as whoever pressed, or start empty. Repo decides who may, and says why the template refuses.
 *
 * Calls: the repository (2, its id), then one more.
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const what = formText(await request.formData(), "do");
  const here = repoPath(repoParam(params));
  if (locals.me === null)
    return redirect(`/signin?next=${encodeURIComponent(here)}`, 303);
  const s = locals.services;
  try {
    const repo = await readRepo(s, repoParam(params));
    // An address the repository has left says so and leads to the new one: nothing is done from it.
    if (repo.moved) return redirect(repoPath(repo.fullName), 303);
    if (what === "again")
      await onRepo(s, "repo template again", (a) =>
        TemplatesClient.tryAgain(a, repo.repoId),
      );
    else if (what === "empty")
      await onRepo(s, "repo template empty", (a) =>
        TemplatesClient.startEmpty(a, repo.repoId),
      );
    return redirect(here, 303);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return redirect(after(here, { failed: failure(e) }), 303);
  }
};

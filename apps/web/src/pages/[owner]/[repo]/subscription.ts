import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { formText } from "../../../lib/form";
import { repoParam, repoPath } from "../../../lib/format";
import { isHears, setHears } from "../../../lib/repo/hears";
import { readRepo } from "../../../lib/repo/read";
import { backPath } from "../../../lib/watch";

/**
 * What you hear from this repository, from the Watch menu in its header: `hears` is
 * `participating`, `all` or `ignore` (lib/repo/hears.ts). Back to the page either way; a refusal
 * comes back as `hears_error` for the header to say.
 *
 * Calls: the repository (2), then the Inbox's mute and the repository's watch (2). At most 4.
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const form = await request.formData();
  const name = repoParam(params);
  const hears = formText(form, "hears");
  const back = backPath(formText(form, "back")) ?? repoPath(name);
  const to = (error?: string) =>
    redirect(
      error === undefined
        ? back
        : `${back}${back.includes("?") ? "&" : "?"}${new URLSearchParams({ hears_error: error })}`,
      303,
    );
  if (locals.me === null || locals.services.viewerId === null)
    return redirect(`/signin?next=${encodeURIComponent(back)}`, 303);
  if (!isHears(hears)) return to("That isn't one of the choices.");
  try {
    const repo = await readRepo(locals.services, name);
    if (repo.moved)
      return to("The repository has moved: choose again on its new page.");
    await setHears(locals.services, { repoId: repo.repoId, name }, hears);
    return to();
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return to(e.message);
  }
};

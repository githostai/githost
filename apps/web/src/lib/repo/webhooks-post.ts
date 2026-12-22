// What a webhook's pages do with a posted form, for a repository's and an organization's alike
// (githost#722, githost#604): a refusal is said on the page, never as an error page.
import { HttpError } from "@githost/lib/http-error";
import type * as Webhooks from "@githost/repo/webhooks";
import type { AstroGlobal } from "astro";
import {
  hookRefusal,
  NEW_HOOK,
  readHookForm,
  typedOf,
  type HookProblems,
  type HookTyped,
} from "../hooks-form";
import {
  addHook,
  changeHook,
  pingOne,
  redeliverOne,
  removeHook,
  type HooksOf,
} from "./webhooks";
import { pressed } from "../press";
import { deliveryParam } from "./webhooks-words";

type Ctx = Pick<AstroGlobal, "request" | "redirect" | "response">;

const IN_PERSON =
  "Only a person can change an organization's webhooks, never an agent.";

/** Ping, Redeliver and Delete, from the hook's own page. */
export async function actOnHook(
  ctx: Ctx,
  of: HooksOf,
  webhookId: number,
): Promise<Response> {
  const form = await ctx.request.formData();
  const act = form.get("action");
  const press = pressed();
  const back = (did: string, sent: { since: string } | undefined = undefined) =>
    ctx.redirect(
      `${of.list}/${String(webhookId)}?${new URLSearchParams({ did, ...sent }).toString()}`,
      303,
    );
  try {
    if (act === "delete") {
      await removeHook(of, webhookId);
      return ctx.redirect(`${of.list}?did=deleted`, 303);
    }
    if (act === "ping") {
      await pingOne(of, webhookId);
      return back("pinged", press);
    }
    const which = form.get("delivery");
    const again = deliveryParam(typeof which === "string" ? which : null);
    if (act !== "redeliver" || again === undefined) return back("unknown");
    await redeliverOne(of, webhookId, again);
    return back("redelivered", press);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status === 403) return back("in-person");
    if (e.status === 404)
      return act === "redeliver"
        ? back("delivery-gone")
        : ctx.redirect(`${of.list}?did=gone`, 303);
    // It keeps no body to send again, and it takes only a few pings and redeliveries an hour.
    if (e.status === 422) return back("not-redeliverable");
    if (e.status === 429) return back("too-many");
    throw e;
  }
}

/**
 * The form that adds a hook, or changes `hook`: what it holds, and what was wrong with what was posted, which is
 * shown again without its secret. A Response once it's saved.
 */
export async function hookFormPost(
  ctx: Ctx,
  of: HooksOf,
  hook: Webhooks.Val | undefined,
): Promise<
  Response | { readonly typed: HookTyped; readonly problems: HookProblems }
> {
  if (ctx.request.method !== "POST")
    return {
      typed: hook === undefined ? NEW_HOOK : typedOf(hook),
      problems: {},
    };
  const read = readHookForm(await ctx.request.formData(), hook !== undefined);
  ctx.response.status = 422;
  if ("problems" in read) return read;
  const press = pressed();
  try {
    const saved =
      hook === undefined
        ? await addHook(of, read.write)
        : await changeHook(of, hook.webhookId, read.write);
    return ctx.redirect(
      `${of.list}/${String(saved.webhookId)}?${new URLSearchParams(hook === undefined ? { did: "added", ...press } : { did: "changed" }).toString()}`,
      303,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404 && hook !== undefined)
      return ctx.redirect(`${of.list}?did=gone`, 303);
    return {
      typed: read.typed,
      problems:
        e.status === 403
          ? { form: IN_PERSON }
          : // The Repo answers someone it won't let manage hooks as if there were none.
            e.status === 404
            ? { form: `This sign-in can't manage ${of.name}'s webhooks.` }
            : hookRefusal(e.message),
    };
  }
}

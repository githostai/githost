import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { closeQuestion } from "../../../lib/account/close-question";
import { afterClose } from "../../../lib/account/closed-question.ts";
import { formText } from "../../../lib/form";
import { agentPath, loginParam } from "../../../lib/format";
import { backPath } from "../../../lib/watch";

/**
 * Close without answering (githost/githost#886), from beside an agent's question: `on` is the page it asked on, none
 * for a message, and `back` the page the button is on, which says what came of it.
 *
 * Calls: at most 3 (lib/account/close-question.ts).
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const login = loginParam(params.name);
  const form = await request.formData();
  const back = backPath(formText(form, "back")) ?? agentPath(login);
  if (locals.me === null || locals.services.viewerId === null)
    return redirect(`/signin?next=${encodeURIComponent(back)}`, 303);
  const text = formText(form, "on");
  const on = text === "" ? null : text;
  const short = login.slice(login.indexOf("/") + 1);
  try {
    await closeQuestion(locals.services, login, on);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const failed = `${short}'s question wasn't closed: ${e.message}.`;
    return redirect(afterClose(back, { failed }, null, Date.now()), 303);
  }
  const done = `You closed ${short}'s question without answering. githost tells ${short}.`;
  return redirect(afterClose(back, { done }, { login, on }, Date.now()), 303);
};

import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import {
  afterClose,
  CALLED_OFF,
} from "../../../lib/account/closed-question.ts";
import { agentAct } from "../../../lib/account/profile";
import { formText } from "../../../lib/form";
import { agentPath, loginParam } from "../../../lib/format";
import { backPath } from "../../../lib/watch";

/**
 * Call it off (githost/githost#1156): the agent's start, which waits for a computer, won't happen. `back` is the page
 * the button is on, which says what came of it. One that has begun meanwhile goes on: whoever pressed saw it waiting.
 *
 * Calls: 2 (lib/account/profile.ts agentAct).
 */
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const login = loginParam(params.name);
  const form = await request.formData();
  const back = backPath(formText(form, "back")) ?? agentPath(login);
  if (locals.me === null || locals.services.viewerId === null)
    return redirect(`/signin?next=${encodeURIComponent(back)}`, 303);
  const short = login.slice(login.indexOf("/") + 1);
  const said = (s: { done: string } | { failed: string }, off: boolean) =>
    redirect(
      afterClose(back, s, off ? { login, on: CALLED_OFF } : null, Date.now()),
      303,
    );
  try {
    await agentAct(locals.services, login, { kind: "call-off" });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return said(
      {
        failed:
          e.type === "begun" || e.type === "no-session"
            ? `${short} wasn't waiting to start anymore, so nothing was called off. Its page says how it stands.`
            : `${short} still waits to start: ${e.message}.`,
      },
      false,
    );
  }
  return said({ done: `You called it off, so ${short} won't start.` }, true);
};

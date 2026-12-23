// An open agent's page asks this every few seconds, same origin: `GET /-/read/agent?agent=<owner/name>&of=<session.delivery,…>`
// answers {stamp, at, answers} (lib/account/agent-now.ts), and the page reads itself again when the stamp has
// changed (components/agents/KeepsUp.astro). It asks about the agent and whichever session is its newest, so
// one that starts while the page is open is seen too.
//
// An agent whose statuses the viewer can't read answers 404; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 4 (the directory, its home, its session, its answers).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { agentNow } from "../../../lib/account/agent-now";
import { ANSWERS_ASKED } from "../../../lib/account/answers";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const agent = url.searchParams.get("agent") ?? "";
  if (agent === "") return json(400, { message: "agent is required" });
  const of = (url.searchParams.get("of") ?? "")
    .split(",")
    .filter((k) => k !== "")
    .slice(0, ANSWERS_ASKED);
  try {
    return json(200, await agentNow(locals.services, agent, of));
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

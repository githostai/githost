// What one of a session's subagents did, for its conversation (githost/githost#612), same origin:
// `GET /-/read/subagent?agent=<owner/name>&session=<id>&call=<id>[&repo=<owner/name>]` answers `{rows, cutOff}`
// (lib/account/transcript-view.ts SubagentRows), read and drawn as /-/read/transcript's chunks are. Where it has
// none, `{none}`: "not-yet" while the subagent works, "not-chosen" where it stays on a person's computer until they say
// otherwise ("yours" to that person), "not-kept" where it won't come. A conversation the viewer can't read is 404, as
// one that isn't there: auth's own check.
//
// Bounds, in subrequests: 2 (the directory's agent by login, auth's subagent, at most 4 MiB of it).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { subagentRead } from "../../../lib/account/sessions";
import {
  subagentRows,
  type SubagentRows,
} from "../../../lib/account/transcript-view";

/** This read's answer. */
export type SubagentSaid =
  | SubagentRows
  | { readonly none: "not-yet" | "not-chosen" | "yours" | "not-kept" };

const json = (
  status: number,
  body: SubagentSaid | { readonly message: string },
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const agent = url.searchParams.get("agent") ?? "";
  const session = url.searchParams.get("session") ?? "";
  const call = url.searchParams.get("call") ?? "";
  const repo = url.searchParams.get("repo") ?? "";
  if (agent === "" || session === "" || call === "")
    return json(400, { message: "agent, session and call are required" });
  try {
    const read = await subagentRead(locals.services, agent, session, call);
    if (read === "none") return json(200, { none: "not-kept" });
    if (typeof read === "string") return json(200, { none: read });
    return json(
      200,
      subagentRows(read, /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

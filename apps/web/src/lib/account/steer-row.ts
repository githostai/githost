// Writing to an agent from its line in a list of what agents said (/agents, an organization's Agents
// tab): which row's box is open, what a send came to, and what the open box needs. The box is
// components/agents/WriteBox.astro and the send lib/account/write-to.ts, as on the agent's own page.
//
// ?write=<login> opens that row's box (&as=comment on its other tab); ?sent=<login> follows a send.
import * as ReadsClient from "@githost/repo/reads";
import { agentShown } from "../format";
import { formText } from "../form";
import type { Services } from "../services/request";
import { writeToAgent } from "./write-to";

/** The row whose box is open, and what came of the send it follows. */
export interface Writing {
  readonly agent: string;
  readonly tab: "message" | "comment";
  readonly typed: string;
  readonly failed: string | null;
  /** Everyone above it, read again because they had changed; null otherwise. */
  readonly readers: readonly string[] | null;
}

/** What the page's request says of writing: a box to open, or a send that just went. */
export type Steered =
  | { readonly redirect: string }
  | { readonly open: Writing | null; readonly sent: string | null };

/**
 * A page's GET or POST about writing to an agent. A send that went is a 303 to its row; one that
 * didn't is the page again with the box open and the words in it. `form` is the POST's, read once by
 * the page; one about something else opens nothing. 5 calls at most for a send.
 */
export async function steerAnswer(
  s: Services,
  form: FormData | null,
  url: URL,
  back: (params: Record<string, string>) => string,
): Promise<Steered> {
  const q = url.searchParams;
  if (form === null) {
    const agent = q.get("write");
    return {
      sent: q.get("sent"),
      open:
        agent === null
          ? null
          : {
              agent,
              tab: q.get("as") === "comment" ? "comment" : "message",
              typed: "",
              failed: null,
              readers: null,
            },
    };
  }
  const agent = formText(form, "to");
  const written = /^[\w.-]+\/[\w.-]+$/.test(agent)
    ? await writeToAgent(s, agent, form)
    : null;
  if (written === null) return { open: null, sent: null };
  if ("done" in written) {
    const before = q.get("before");
    const at = agentShown(agent, agent.slice(0, agent.indexOf("/")));
    return {
      redirect: `${back({ ...(before === null ? {} : { before }), sent: agent })}#a-${at}`,
    };
  }
  return {
    sent: null,
    open: {
      agent,
      tab: formText(form, "action") === "message" ? "message" : "comment",
      typed: formText(form, "text"),
      failed: written.failed,
      readers: written.readers ?? null,
    },
  };
}

/**
 * Whether anyone can read `repo` (`owner/name`), as the viewer's own read of it says: what a comment
 * there would mean. Null where they don't read it, or it couldn't be asked, and the box says less. 1 call.
 */
export async function anyoneReads(
  s: Services,
  repo: string,
): Promise<boolean | null> {
  const [owner = "", name = ""] = repo.split("/");
  try {
    const { found } = await s.withSeal(async (on) => {
      s.budget.spend("repo reads readable");
      const { reads } = await s.rest(on);
      return ReadsClient.readable(reads, { names: [{ owner, name }] });
    });
    return found[0] === undefined
      ? null
      : found[0].repo.visibility === "public";
  } catch (e) {
    console.error("steer: a repository's visibility", e);
    return null;
  }
}

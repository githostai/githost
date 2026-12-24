// Writing to an agent from its line in a list of what agents said (/agents, an organization's Agents
// tab): which row's box is open, what a send came to, and what the open box needs. The box is
// components/agents/WriteBox.astro and the send lib/account/write-to.ts, as on the agent's own page.
//
// ?write=<login> opens that row's box (&as=comment on its other tab); ?sent=<login>&sent_at=<ms> follows a send
// (&as=comment, of a comment).
import { failureLine } from "@githost/lib/failure-line";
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

/** A send its page has just come back from. */
export interface Sent {
  readonly agent: string;
  /** Just before it went: what the agent asked by then, this answers; what it asks later is a new question. */
  readonly at: number;
  readonly as: Writing["tab"];
}

/** What the page's request says of writing: a box to open, or a send that just went. */
export type Steered =
  | { readonly redirect: string }
  | { readonly open: Writing | null; readonly sent: Sent | null };

const tabOf = (q: URLSearchParams): Writing["tab"] =>
  q.get("as") === "comment" ? "comment" : "message";

/** The send an address names: never one from later than now. */
function sentOf(q: URLSearchParams): Sent | null {
  const agent = q.get("sent");
  const at = Number(q.get("sent_at"));
  return agent === null || !Number.isSafeInteger(at) || at < 1
    ? null
    : { agent, at: Math.min(at, Date.now()), as: tabOf(q) };
}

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
      sent: sentOf(q),
      open:
        agent === null
          ? null
          : {
              agent,
              tab: tabOf(q),
              typed: "",
              failed: null,
              readers: null,
            },
    };
  }
  const agent = formText(form, "to");
  const from = Date.now();
  const written = /^[\w.-]+\/[\w.-]+$/.test(agent)
    ? await writeToAgent(s, agent, form)
    : null;
  if (written === null) return { open: null, sent: null };
  if ("done" in written) {
    const before = q.get("before");
    const at = agentShown(agent, agent.slice(0, agent.indexOf("/")));
    return {
      redirect: `${back({
        ...(before === null ? {} : { before }),
        sent: agent,
        sent_at: String(from),
        ...(formText(form, "action") === "message" ? {} : { as: "comment" }),
      })}#a-${at}`,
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
    console.error(failureLine("steer: a repository's visibility", e));
    return null;
  }
}

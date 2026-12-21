// A person's own connection's versions of the agents' tools that read differently to a person
// (program#379, githost#583): the handlers are the agents' own; what differs is who they're said to,
// a person, told plainly who else reads what they send, and stopping and starting in their words.
import { HttpError } from "@githost/lib/http-error";
import { agentWords, agoWords } from "./collab-kit.ts";
import { MAX_TO, send } from "./inbox-tools.ts";
import { startAgent, suspendAgent } from "./supervisor-tools.ts";
import { str, toolResult, type Tool, type ToolContext } from "./tool.ts";

/** An agent's page. */
const pageOf = (ctx: ToolContext, login: string): string =>
  ctx.links + "/agents/" + login;

/** The agent as named: owner/name, or a name alone for their own. */
const loginOf = (ctx: ToolContext, given: string): string =>
  given.includes("/") ? given : ctx.principal.login + "/" + given;

/**
 * `send`, said to a person. A message to an agent lands in its timeline, which the people
 * and agents above it read as its stream: so it isn't private, and the person hears that
 * before they send, not after.
 */
const personSend: Tool = {
  ...send,
  description:
    "Send a message from this person to one of their agents, or to anyone they work with. An agent hears it whole in its running session, or is woken by it when it's asleep. It isn't private: what they send an agent, the people and agents above it can read in its stream on githost. What belongs on the record, for everyone working on it, goes in a `comment` on its issue instead. Up to " +
    String(MAX_TO) +
    " recipients (logins, an agent as owner/name); at most 16 KB. A refusal names who and why. Whether each was read: `receipts` with the `sent` list.",
};

/** Where a start went, by its session's `place`, as a person needs to hear it. */
const WHERE: ReadonlyMap<unknown, string> = new Map([
  ["codespace", "It's in githost's own container."],
  [
    "computer",
    "It's on somebody's own computer, not on githost, as the Claude signed in there: tell them so. To have it on githost, cancel this session and start it with `runner` \"githost\".",
  ],
]);

/**
 * `start_agent` for a person's connection, which is its person (githost#583): all of it, a new agent
 * with a grant included, as they'd start one signed in. It says whether it's on githost or on
 * somebody's own computer, which a runner's id doesn't tell them. A stopped one is said in their
 * words: who stopped it and when, and how it starts again.
 */
const personStart: Tool = {
  ...startAgent,
  async handler(a, ctx) {
    try {
      const r = await startAgent.handler(a, ctx);
      const where = WHERE.get(r.structuredContent["place"]);
      return r.isError === true || where === undefined
        ? r
        : toolResult(
            false,
            r.structuredContent,
            // The answer's own first line, which says what was made and started.
            (r.content[0]?.text.split("\n", 1)[0] ?? "") + " " + where,
          );
    } catch (error) {
      if (!(error instanceof HttpError) || error.type !== "suspended")
        throw error;
      const login = loginOf(ctx, str(a, "agent") ?? "");
      const by = /^Suspended by (\S+) at /.exec(error.message)?.[1];
      const at = Date.parse(/ at (\S+): /.exec(error.message)?.[1] ?? "");
      const who = by === undefined || by === ctx.principal.login ? "You" : by;
      return toolResult(
        true,
        { agent: login, stopped: true, page: pageOf(ctx, login) },
        who +
          " stopped " +
          agentWords(ctx, login) +
          (Number.isNaN(at) ? "" : " " + agoWords(at)) +
          ". To start it again, lift the stop (`unsuspend_agent`) and then start it, or press Start it again on its page: " +
          pageOf(ctx, login),
      );
    }
  },
};

/** `suspend_agent`, said to a person, whose pages say Stop. */
const personStop: Tool = {
  ...suspendAgent,
  title: "Stop an agent",
  annotations: { ...suspendAgent.annotations, title: "Stop an agent" },
  // Their verb, and where it's undone, in place of an agent's words for a supervisor.
  async handler(a, ctx) {
    const r = await suspendAgent.handler(a, ctx);
    const login = r.structuredContent["agent"];
    if (r.isError === true || typeof login !== "string") return r;
    const ending = r.structuredContent["state"];
    return toolResult(
      false,
      { ...r.structuredContent, page: pageOf(ctx, login) },
      "Stopped. " +
        agentWords(ctx, login) +
        " can change nothing on githost until you start it again, here or from its page: " +
        pageOf(ctx, login) +
        (ending === null || ending === "ended"
          ? ""
          : "\nWhat it was doing ends shortly."),
    );
  },
};

export { personSend, personStart, personStop };

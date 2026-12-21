// A person's own connection's tools for reaching their agents (program#379): talking to one, and
// restarting one that stopped. The handlers are the agents' own; what differs is who they're said
// to: a person, told plainly who else reads what they send, and a restart that can't make an agent.
import { HttpError } from "@githost/lib/http-error";
import { agentWords, agoWords } from "./collab-kit.ts";
import { MAX_TO, send } from "./inbox-tools.ts";
import { startAgent, suspendAgent } from "./supervisor-tools.ts";
import {
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
} from "./tool.ts";

/** An agent's page, where only its person starts it again once it's stopped. */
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

/** One of their agents. */
const AGENT_NAMED = {
  type: "string",
  description:
    "The agent's login: owner/name (an organization's agent, or theirs), or its name alone for one of their own.",
} as const;

/**
 * `start_agent` for a person's connection: it starts an agent that exists, and never makes one,
 * since a chat that makes agents and grants them authority is more than restarting what stopped.
 * The Account decides who may (auth's stop-ops standingOf): the agent's person owner, or an
 * organization member in its chain; a connector acts as a person, never as an organization's
 * owner.
 */
const restartAgent: Tool = {
  ...startAgent,
  title: "Restart an agent",
  description:
    "Start one of their agents that isn't running: one that stopped, failed to start, or ran out of budget (`agents` says which, and why). It resumes its last conversation, with its memory, on the runner that holds its folder; `fresh: true` starts it fresh from its record instead. `message` is their words to it as it starts; `goal` gives it a new goal; left out, it goes on with the goal it had. Only an agent they may start: their own, or an organization's in their tree. It makes no new agent.",
  inputSchema: object(
    {
      agent: AGENT_NAMED,
      message: {
        type: "string",
        description:
          "Their words to it, up to 10,000 characters: it hears them as theirs when it starts.",
      },
      goal: {
        type: ["object", "null"],
        description:
          'A new goal: an issue `{"repo": "owner/name", "number": 12}`. Left out, the goal it had.',
        properties: {
          repo: { type: "string" },
          number: { type: "integer", minimum: 1 },
          path: { type: "string" },
        },
      },
      fresh: {
        type: "boolean",
        description:
          "true: start it fresh from its record rather than resume its last conversation.",
      },
    },
    ["agent"],
  ),
  annotations: { ...startAgent.annotations, title: "Restart an agent" },
  // The directory read, the start.
  bound: 2,
  // A stopped one is started again on its page, never from here (githost#583): said so, in their words.
  async handler(a, ctx) {
    try {
      return await startAgent.handler(a, ctx);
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
          ". Start it again from its page: " +
          pageOf(ctx, login),
      );
    }
  },
  // The transport refuses any argument the schema doesn't name, so a grant never reaches the
  // handler: nothing is made.
};

/**
 * `suspend_agent`, said to a person, whose pages say Stop. A connection can't lift one, their own
 * included, so a chat talked into something can only take away (githost#583): that's said before it.
 */
const personStop: Tool = {
  ...suspendAgent,
  title: "Stop an agent",
  description:
    "Stop one of their agents, now and until they start it again: it can change nothing on githost, and its session ends with its work saved. The agents it made go on. Only when they ask for it. Starting it again is theirs to do on its page on githost, never from here, so say so. To change what it's doing and not stop it, `send` it their words or give it a new goal (`set_goal`).",
  inputSchema: object(
    {
      agent: AGENT_NAMED,
      reason: {
        type: "string",
        maxLength: 500,
        description:
          "Why, in their words: whoever finds it stopped reads this. Left out, none is given.",
      },
    },
    ["agent"],
  ),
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
        " can change nothing on githost until you start it again from its page: " +
        pageOf(ctx, login) +
        (ending === null || ending === "ended"
          ? ""
          : "\nWhat it was doing ends shortly."),
    );
  },
};

export { personSend, personStop, restartAgent };

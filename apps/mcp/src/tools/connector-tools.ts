// A person's own connection's versions of the agents' tools that read differently to a person
// (program#379, githost#583): the handlers are the agents' own; what differs is who they're said to,
// a person, told plainly who else reads what they send, and stopping and starting in their words.
import type * as Session from "@githost/auth/session";
import { heldWords, isComputerWaits } from "@githost/lib/held-words";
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

type On = {
  readonly kind: string;
  readonly name: string | null;
  readonly codespace?: Session.On["codespace"];
  readonly others: readonly { readonly name: string; readonly kind: string }[];
};

const isOn = (v: unknown): v is On =>
  typeof v === "object" && v !== null && "kind" in v && "others" in v;

type Waits = Session.StartWaits;

/** Every reason a start waits: one added to auth's has to be added here. */
const WAITS: Readonly<Record<Waits, true>> = {
  offline: true,
  full: true,
  "sign-in": true,
  limit: true,
  "not-standing-by": true,
  stopped: true,
  "claude-missing": true,
  "not-trusted": true,
  "signing-in": true,
};

const isWaits = (v: unknown): v is Waits =>
  typeof v === "string" && Object.hasOwn(WAITS, v);

/** What a start waits for where it went, as the pages say it to its person (held-words). */
function waitsWords(on: On, waits: Waits): string {
  if (on.kind === "codespace")
    return heldWords({
      on: "codespace",
      name: on.name ?? "their codespace",
      // Their own start brings their codespace up (program#474).
      waking: waits === "offline",
      standingBy: waits !== "not-standing-by",
      signedIn: waits !== "sign-in",
      full: waits === "full",
      stopped: waits === "stopped",
      limited: waits === "limit",
    }).line;
  return heldWords({
    on: "computer",
    name: on.name ?? "its computer",
    waits: isComputerWaits(waits) ? waits : "offline",
    // A person's own start, which this is, waits however long it takes (githost/githost#1156).
    lasts: true,
  }).line;
}

/**
 * What to tell them of a start that waits, or whose codespace is asleep: with where they sign in to Claude, in the
 * first answer, since somebody who has to do something shouldn't have to ask to hear it (program#492). A sign-in can
 * end while a codespace sleeps, so for one asleep it's only known once it's up.
 */
function tellWords(ctx: ToolContext, on: On, waits: Waits): string {
  const tell = `Tell them: "${waitsWords(on, waits)}"`;
  const { codespace } = on;
  if (
    codespace === undefined ||
    !(
      waits === "sign-in" ||
      waits === "offline" ||
      // Room is no use there until somebody signs in.
      (waits === "full" && codespace.signedIn === false)
    )
  )
    return tell;
  const page = ctx.links + "/codespaces/" + encodeURIComponent(codespace.name);
  return waits === "sign-in" || codespace.signedIn === false
    ? `Tell them: "${waitsWords(on, "sign-in")}" Give them the page with its terminal: ${page}`
    : !codespace.asleep
      ? `It's starting in their codespace ${on.name ?? ""}. Nobody has seen yet whether they're signed in to Claude there, so tell them that if they aren't, they sign in from the terminal on its page, and give them it: ${page}`
      : `${tell} That holds if they're still signed in to Claude there, which githost knows only once it's up. So say too that if they aren't, they sign in from the terminal on its page, and give them it: ${page} Once it's up, \`held\` in \`agent\`'s answer says whether it waits for that.`;
}

/** Where a start went, in a person's words, and when it waits, where else it could go (githost#583). */
function whereWords(ctx: ToolContext, on: On, waits: unknown): string {
  if (on.kind === "githost")
    return "It's in githost's own container, on the Claude credential they keep there.";
  const codespace = on.kind === "codespace";
  const named = on.name === null ? "" : " " + on.name;
  // One asleep comes up for this start. One that's up may have nobody signed in, or not have said.
  if (
    !isWaits(waits) &&
    on.codespace !== undefined &&
    (on.codespace.asleep || on.codespace.signedIn !== true)
  )
    return tellWords(ctx, on, "offline");
  if (!isWaits(waits))
    return codespace
      ? `It's in their codespace${named}, as the Claude signed in there. One that's asleep wakes for it.`
      : `It's on the computer${named}, as the Claude signed in there.`;
  const tell = tellWords(ctx, on, waits);
  // It's coming up for this start, so there's nothing to choose again.
  if (codespace && waits === "offline") return tell;
  const others = [
    // githost's own is said below, with what it costs.
    ...on.others
      .filter((o) => o.kind !== "githost")
      .map((o) =>
        o.kind === "codespace" ? "their codespace " + o.name : o.name,
      ),
    // Waiting in a codespace may be because they chose only those, so githost isn't offered over it.
    ...(codespace
      ? []
      : [
          'githost\'s own container (`runner` "githost"), which uses the Claude credential they keep there, if they keep one: an API key there is billed for what it uses',
        ]),
  ];
  return others.length === 0
    ? tell
    : tell +
        " Ask whether to wait or start it somewhere else now: " +
        others.join(", or ") +
        ". It begins a new conversation anywhere else. To move it, on their word: `cancel_session` first, which takes this start back so it can't begin later, then `start_agent` with that `runner` and the same goal and message.";
}

/**
 * `start_agent` for a person's connection, which is its person (githost#583): one of theirs, or a new
 * one, as they'd start it signed in. It says where it went by name, and when that computer is off or full, where else it could go. A stopped one is said in their
 * words: who stopped it and when, and how it starts again.
 */
const personStart: Tool = {
  ...startAgent,
  async handler(a, ctx) {
    try {
      const r = await startAgent.handler(a, ctx);
      const { on, waits, kept } = r.structuredContent;
      return r.isError === true || !isOn(on)
        ? r
        : toolResult(
            false,
            r.structuredContent,
            // The answer's own first line, which says what was made and started.
            (r.content[0]?.text.split("\n", 1)[0] ?? "") +
              " " +
              whereWords(ctx, on, waits) +
              (kept === true
                ? " It's kept to their codespaces from now on: they can change that on its page."
                : kept === false
                  ? " This start is in their codespaces, but that couldn't be kept for its next ones: they can choose it on its page."
                  : ""),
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

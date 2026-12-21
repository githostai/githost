// What's waiting for a person, in words, for a chat to say back (githost/program#314): their agents that
// say a goal is done, then what asks for them by name, by the one rule Home and GET /user/ready have. It
// answers any client, whether it draws views or not.
import * as InboxClient from "@githost/repo/inbox";
import { readable } from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import { namesOf } from "@githost/rest/names";
import {
  readyThrough,
  type ReadyItem,
  type ReadyShape,
} from "@githost/rest/ready";
import { INBOX_PURPOSE, iso } from "./collab-kit.ts";
import { ORG, treeOf } from "./supervisor-tools.ts";
import {
  READ,
  object,
  str,
  toolResult,
  type Tool,
  type ToolContext,
} from "./tool.ts";

const READS_PURPOSE = "reads";
const STATUS_PURPOSE = "status";

/** The agents looked at for a goal they say is done: those that changed last, one page of the listing. */
const LOOKED_AT = 100;

/** What each kind of ask is, in words before its title. */
const SAID: Readonly<Record<ReadyShape["groups"][number]["kind"], string>> = {
  failed: "Something stopped",
  build: "A build failed",
  review: "Your review is asked for",
  approval: "A run waits for your approval",
  key: "Asks for a key",
  transcripts: "Asks to read transcripts",
  invitation: "You're invited",
  assigned: "Assigned to you",
  mention: "Mentions you",
  ask: "Waits for you",
};

const readyFor = (ctx: ToolContext): Promise<ReadyShape> =>
  readyThrough(
    ctx.links,
    {
      ready: (q) =>
        ctx.call(
          "repo",
          (token) =>
            InboxClient.ready(
              { InboxDomain: ctx.bindings.InboxDomain, token },
              { accountId: ctx.principal.id },
              q,
            ),
          INBOX_PURPOSE,
        ),
      readable: (ids) =>
        ctx.call(
          "repo",
          (token) =>
            readable(
              { RepoService: ctx.bindings.RepoService, token },
              { names: [], ids },
            ),
          READS_PURPOSE,
        ),
      accountId: ctx.principal.id,
      names: (ids) => namesOf({ directory: ctx.directory }, [], ids),
    },
    {},
  );

/** An agent that says its goal is done, and whose answer is the caller's to give. */
interface SaysDone {
  readonly agent: string;
  readonly goal: string;
  /** For `answer_goal`; null where its home hasn't heard one. */
  readonly version: number | null;
  readonly said_at: string | null;
  readonly evidence: readonly Listing.Evidence[];
  readonly page: string;
}

/**
 * Those of `page` that wait on the caller to say whether a goal is done: ones the caller set the goal
 * of, or made. An agent further down answers to the one that leads it, which hears it instead.
 */
const saysDone = (
  ctx: ToolContext,
  owner: string,
  page: Listing.Page,
): SaysDone[] =>
  page.agents.flatMap((a): SaysDone[] => {
    const { held } = a;
    const me = ctx.principal.id;
    if (
      held === null ||
      held.state !== "says_done" ||
      !a.mayCall ||
      a.retiredAt !== null ||
      (held.setBy !== me && a.creatorId !== me)
    )
      return [];
    const agent = owner + "/" + a.login;
    return [
      {
        agent,
        goal: held.sentence,
        version: held.version,
        said_at: iso(held.claim?.at ?? null),
        evidence: held.claim?.evidence ?? [],
        page: ctx.links + "/agents/" + agent,
      },
    ];
  });

const doneLine = (d: SaysDone): string =>
  d.agent +
  " says its goal is done: " +
  d.goal +
  (d.evidence.length === 0
    ? "\n  It names nothing that shows it."
    : "\n  What it says shows it: " +
      d.evidence.map((e) => e.ref).join(", ") +
      ".") +
  "\n  Is it done, or not yet, and why? " +
  d.page;

const askLine = (kind: string, repo: string | null, a: ReadyItem): string =>
  kind +
  (a.subject.title === "" ? "" : ": " + a.subject.title) +
  (repo === null ? "" : " (" + repo + ")") +
  (a.mention === null
    ? ""
    : "\n  " + (a.mention.author ?? "Someone") + ": " + a.mention.quote) +
  "\n  " +
  a.subject.html_url;

const waitingForMe: Tool = {
  name: "waiting_for_me",
  title: "What's waiting for you",
  description:
    "What's waiting for this person, in words: their agents that say a goal is done (`says_done`), then what asks for them by name (`asks`: something that stopped, a review, an approval, a question that mentions them, an assignment), what went wrong first and then the longest waiting. Use it for \"what does it need from me?\". Give them each one plainly, with the question it asks, and pass on what they answer in their own words: `answer_goal` for a goal, `comment` on the issue for a question there (read it first with `issue`), `send` to say something to an agent. Reading it marks nothing as seen. `org` looks at an organization's agents in place of their own.",
  inputSchema: object({ org: ORG }, []),
  annotations: { title: "What's waiting for you", ...READ },
  purpose: INBOX_PURPOSE,
  otherPurposes: [READS_PURPOSE, STATUS_PURPOSE],
  // What's ready, which of its repositories the caller reads, and who wrote; the organization's id;
  // and the agents.
  bound: 5,
  write: false,
  async handler(a, ctx) {
    const org = str(a, "org");
    const tree = await treeOf(ctx, org, undefined);
    if (!("home" in tree)) return tree;
    const [ready, listed] = await Promise.all([
      readyFor(ctx),
      ctx.call(
        "repo",
        (token) =>
          TenantClient.listing(
            { TenantDomain: ctx.bindings.TenantDomain, token },
            { tenantId: tree.home },
            {
              sort: "changed",
              incident: null,
              below: null,
              ready: false,
              creator: null,
              repo: null,
              withMe: false,
              after: null,
              limit: LOOKED_AT,
            },
          ),
        STATUS_PURPOSE,
      ),
    ]);
    const done = saysDone(ctx, org ?? ctx.principal.login, listed);
    const asks = ready.groups.flatMap((g) =>
      g.asks.map((ask) => ({
        kind: g.kind,
        title: ask.subject.title,
        repo: g.repository?.full_name ?? null,
        page: ask.subject.html_url,
        since: ask.ready_since,
        mention: ask.mention,
      })),
    );
    const lines = [
      ...done.map(doneLine),
      ...ready.groups.flatMap((g) =>
        g.asks.map((ask) =>
          askLine(SAID[g.kind], g.repository?.full_name ?? null, ask),
        ),
      ),
    ];
    const more = ready.more || ready.groups.some((g) => g.more);
    const notes = [
      ...(more
        ? ["More waits in the Inbox: " + ctx.links + "/notifications"]
        : []),
      ...(listed.next === null
        ? []
        : [
            "Only the " +
              String(LOOKED_AT) +
              " agents that changed last were looked at for a goal they say is done.",
          ]),
    ];
    return toolResult(
      false,
      { says_done: done, asks, more, all_agents: listed.next === null },
      [
        lines.length === 0
          ? "Nothing is waiting for you."
          : lines.map((l) => "- " + l).join("\n"),
        ...notes,
      ].join("\n\n"),
    );
  },
};

export { waitingForMe };

// What's waiting for a person, in words, for a chat to say back (githost/program#314): their agents that
// can't go on, since those are losing time; then those waiting for their answer; then the ones that say a goal is done; then what asks for them
// by name, by the one rule Home and GET /user/ready have. It answers any client, whether it draws views or
// not. An agent that asked its person something and rests isn't told from one that's finished yet
// (githost#653) unless it said it can't go on without an answer, so with nothing listed the answer says what it can't see.
import { causeOfMany, causeWords } from "@githost/auth/cause-words";
import { causeRow, isCause } from "@githost/lib/causes";
import * as InboxClient from "@githost/repo/inbox";
import { readable } from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import { Listing } from "@githost/repo/tenant";
import { namesOf } from "@githost/rest/names";
import {
  readyThrough,
  type ReadyItem,
  type ReadyShape,
} from "@githost/rest/ready";
import { INBOX_PURPOSE, agentWords, agoWords, iso } from "./collab-kit.ts";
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

/** The agents looked at: those that changed last, one page of the listing. */
const LOOKED_AT = 100;

/** What each kind of ask is, in words before its title. */
const SAID: Readonly<Record<ReadyShape["groups"][number]["kind"], string>> = {
  failed: "Something stopped",
  build: "A build failed",
  review: "Your review is asked for",
  changes: "Changes are asked for on your pull request",
  approved: "Your pull request is approved",
  approval: "A run waits for your approval",
  key: "Asks for a key",
  transcripts: "An agent was used on a computer",
  permission: "Asks you to allow a step",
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
      names: (ids, repoIds) =>
        namesOf({ directory: ctx.directory }, repoIds, ids),
    },
    {},
  );

/** Agents that can't go on, stopped by one thing nobody chose. */
interface Stuck {
  readonly agents: readonly string[];
  readonly why: string;
  /** What gets them going again. */
  readonly needs: string;
  readonly since: string | null;
  readonly page: string;
}

/**
 * Those of `page` that can't go on, the longest stuck first. One cause about one thing (a machine, an
 * account's key) is one line, however many it stopped and wherever they are in the team, since one act
 * puts it right. A spent budget and an agent that isn't getting messages are said of the caller's own: one further
 * down has a lead who hears it. One somebody stopped was a choice, and isn't stuck.
 */
function stuckOf(ctx: ToolContext, owner: string, page: Listing.Page): Stuck[] {
  const alike = new Map<
    string,
    { at: number; rows: Listing.Listed[]; why: string; needs: string }
  >();
  const add = (
    key: string,
    a: Listing.Listed,
    at: number | null,
    said: { readonly why: string; readonly needs: string },
  ): void => {
    const known = alike.get(key);
    if (known === undefined)
      alike.set(key, { at: at ?? a.changedAt, rows: [a], ...said });
    else {
      known.rows.push(a);
      known.at = Math.min(known.at, at ?? a.changedAt);
    }
  };
  for (const a of page.agents) {
    if (a.retiredAt !== null || a.stop !== null) continue;
    const mine = a.creatorId === ctx.principal.id;
    const spentAt = a.spend?.exhaustedAt ?? null;
    if (spentAt !== null) {
      if (mine)
        add("budget " + String(a.accountId), a, spentAt, {
          why: "its budget is spent",
          needs: "It needs more budget, which you add on its page.",
        });
    } else if (a.incident !== null) {
      const { cause, about, since, until } = a.incident;
      add(cause + " " + about, a, since, {
        why: cause,
        needs:
          until === null
            ? cause === "no-plugin"
              ? "A message can't wake it. Renew it, and it goes on in a fresh session."
              : "Once that's put right, start it again."
            : "It goes on by itself after " + (iso(until) ?? "") + ".",
      });
    } else if (a.run.state === "unheard" && mine)
      add("unheard " + String(a.accountId), a, a.run.since, {
        why: "it isn't getting messages",
        needs: "Its page says what to do.",
      });
  }
  return [...alike]
    .toSorted(([, x], [, y]) => x.at - y.at)
    .map(([, s]) => {
      const agents = s.rows.map((a) => owner + "/" + a.login);
      const many = agents.length > 1;
      const known = s.rows[0]?.incident?.cause === s.why;
      // Asleep for want of what they call Claude with, they go on by themselves once they have it.
      const asleep = s.rows.every((a) => a.run.state === "asleep")
        ? true
        : s.rows.some((a) => a.run.state === "asleep")
          ? undefined
          : false;
      const goesOn =
        asleep === true && isCause(s.why) && causeRow(s.why).onceGiven === true;
      return {
        agents,
        why: !known
          ? s.why
          : many
            ? causeOfMany(s.why, asleep)
            : causeWords(s.why, undefined, asleep),
        needs: goesOn
          ? many
            ? "Once that's put right, they go on by themselves."
            : "Once that's put right, it goes on by itself."
          : many
            ? s.needs
                .replace("start it", "start them")
                .replace("It goes on by itself", "They go on by themselves")
            : s.needs,
        since: iso(s.at),
        page: ctx.links + "/agents" + (many ? "" : "/" + (agents[0] ?? "")),
      };
    });
}

/** The most agents one line names. */
const NAMED = 5;

/** An agent's name as the person reads it (agentWords). */
type Naming = (login: string) => string;

const stuckLine = (s: Stuck, name: Naming): string =>
  s.agents.slice(0, NAMED).map(name).join(", ") +
  (s.agents.length > NAMED
    ? " and " + String(s.agents.length - NAMED) + " more"
    : "") +
  " can't go on: " +
  s.why +
  ".\n  " +
  s.needs +
  " " +
  s.page;

/** An agent that said it can't go on without the caller's answer (`send`'s or `comment`'s asks, githost#653). */
interface AsksYou {
  readonly agent: string;
  readonly since: string | null;
  /** Where it asked: `message`, or `mention` on an issue or pull request (which `asks` also lists). */
  readonly on: string | null;
  /**
   * A start held on the caller's codespace or computer (`on` codespace or computer): why (runner, sign-in,
   * limit, offline and the rest of auth's MachineAskReason) and on which machine, by the name it shows. Absent otherwise.
   */
  readonly held?:
    | { readonly reason: string; readonly machine: string }
    | undefined;
  readonly page: string;
}

/** Those of `page` waiting for the caller's answer, the longest waiting first; one that can't go on is said above. */
function asksYouOf(
  ctx: ToolContext,
  owner: string,
  page: Listing.Page,
  stuck: ReadonlySet<string>,
): AsksYou[] {
  return page.agents
    .flatMap((a) =>
      a.asks === null ||
      !Listing.asksOf(a.asks, ctx.principal.id) ||
      a.retiredAt !== null ||
      stuck.has(owner + "/" + a.login)
        ? []
        : [{ a, asks: a.asks }],
    )
    .toSorted((x, y) => x.asks.at - y.asks.at)
    .map(({ a, asks }) => {
      const agent = owner + "/" + a.login;
      return {
        agent,
        since: iso(asks.at),
        on: asks.on,
        ...(asks.thing !== null &&
        (asks.on === "codespace" || asks.on === "computer")
          ? {
              held: {
                reason: asks.thing,
                machine: asks.machineName ?? asks.machine ?? "",
              },
            }
          : {}),
        page: ctx.links + "/agents/" + agent,
      };
    });
}

const HELD_WORDS: Readonly<Record<string, string>> = {
  "sign-in": "sign in to Claude in",
  runner: "run githost-runner in",
  offline: "start",
  stopped: "start",
  "claude-missing": "put Claude Code right on",
  "not-trusted": "run `githost-runner trust` on",
  "signing-in": "finish signing in to Claude on",
};

const asksYouLine = (w: AsksYou, name: Naming): string =>
  w.held !== undefined
    ? w.held.reason === "limit"
      ? name(w.agent) +
        " can't start: " +
        w.held.machine +
        " is asleep, and your cloud machines have reached a limit for the month. It can start once that's raised, in Settings, or the month turns. " +
        w.page
      : name(w.agent) +
        (w.held.reason === "stopped" ? " can't go on" : " can't start") +
        " until you " +
        (HELD_WORDS[w.held.reason] ?? "look at") +
        " " +
        w.held.machine +
        (w.since === null
          ? ""
          : ". It was held " + agoWords(Date.parse(w.since))) +
        ". It starts by itself then. " +
        w.page
    : name(w.agent) +
      " can't go on without your answer" +
      (w.since === null ? "" : ". It asked " + agoWords(Date.parse(w.since))) +
      ".\n  " +
      (w.on === "mention"
        ? "It asked on an issue or pull request: read it there and answer with `comment`. "
        : w.on === "key"
          ? "It asked for a key: its person gives it, or says no, in Notifications. "
          : "What it asked is its newest message to you (`timeline` with this agent): answer with `send`. ") +
      w.page;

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

const doneLine = (d: SaysDone, name: Naming): string =>
  name(d.agent) +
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
    ? a.by === null
      ? ""
      : ", by " + a.by
    : "\n  " + (a.mention.author ?? "Someone") + ": " + a.mention.quote) +
  a.also_asking
    .map(
      (o) =>
        "\n  " +
        (o.by ?? "Someone") +
        (o.quote === null ? " asks something there too" : ": " + o.quote),
    )
    .join("") +
  "\n  " +
  a.subject.html_url;

/**
 * A group's asks as lines. Those that would read the same, as computers with one name do, are one line with
 * each one's page (githost#793): `asks` still holds every one, since each is answered on its own.
 */
function askLines(
  g: ReadyShape["groups"][number],
  asks: readonly ReadyItem[],
): string[] {
  const alike = new Map<string, ReadyItem[]>();
  for (const ask of asks) {
    const said = JSON.stringify([ask.subject.title, ask.by, ask.mention]);
    const same = alike.get(said);
    if (same === undefined) alike.set(said, [ask]);
    else same.push(ask);
  }
  return [...alike.values()].flatMap(([first, ...rest]) =>
    first === undefined
      ? []
      : [
          (rest.length === 0 ? "" : String(rest.length + 1) + " alike. ") +
            [
              askLine(SAID[g.kind], g.repository?.full_name ?? null, first),
              ...rest.map((a) => a.subject.html_url),
            ].join("\n  "),
        ],
  );
}

const waitingForMe: Tool = {
  name: "waiting_for_me",
  title: "What's waiting for you",
  description:
    "What's waiting for this person, in words: their agents that can't go on, and what each needs (`stuck`); then those that said they can't go on without the person's answer (`waiting_for_you`, longest waiting first: read what each asked with `timeline`, or on its issue); then those that say a goal is done (`says_done`); then what asks for them by name (`asks`: a failed build, a review, an approval, a question that mentions them, an assignment). Use it for \"what does it need from me?\". Give them each one plainly, with the question it asks, and pass on what they answer in their own words: `answer_goal` for a goal, `comment` on the issue for a question there (read it first with `issue`), `send` to say something to an agent. An agent that asks without saying it can't go on isn't in `waiting_for_you`, so when this shows little, look at what their agents last said (`statuses`) before you say nothing is waiting. Reading it marks nothing as seen. `org` looks at an organization's agents in place of their own.",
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
    const owner = org ?? ctx.principal.login;
    const name = (login: string): string => agentWords(ctx, login);
    const done = saysDone(ctx, owner, listed);
    const stuck = stuckOf(ctx, owner, listed);
    const waiting = asksYouOf(
      ctx,
      owner,
      listed,
      new Set(stuck.flatMap((x) => x.agents)),
    );
    // What stopped an agent said above is also a notice in the Inbox: said once.
    const said = new Set(
      stuck.flatMap((s) => s.agents.map((x) => ctx.links + "/agents/" + x)),
    );
    const groups = ready.groups.map((g) => ({
      ...g,
      asks: g.asks.filter(
        (x) => g.kind !== "failed" || !said.has(x.subject.html_url),
      ),
    }));
    const asks = groups.flatMap((g) =>
      g.asks.map((ask) => ({
        kind: g.kind,
        title: ask.subject.title,
        repo: g.repository?.full_name ?? null,
        page: ask.subject.html_url,
        since: ask.ready_since,
        by: ask.by,
        mention: ask.mention,
        also_asking: ask.also_asking,
      })),
    );
    const lines = [
      ...stuck.map((x) => stuckLine(x, name)),
      ...waiting.map((x) => asksYouLine(x, name)),
      ...done.map((x) => doneLine(x, name)),
      ...groups.flatMap((g) => askLines(g, g.asks)),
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
              " agents that changed last were looked at.",
          ]),
    ];
    return toolResult(
      false,
      {
        stuck,
        waiting_for_you: waiting,
        says_done: done,
        asks,
        more,
        all_agents: listed.next === null,
      },
      [
        lines.length === 0
          ? // The one place the caveat helps: an agent that asked in its own words isn't counted (githost#653).
            "Nothing is waiting for you. An agent that asked you something in its own words, without saying it's stuck, won't show here; ask what your agents last said to see."
          : lines.map((l) => "- " + l).join("\n"),
        ...notes,
      ].join("\n\n"),
    );
  },
};

export { waitingForMe };

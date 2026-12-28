// Why an agent is resting, in words for whoever it answers to (AgentHeader, beside its state): what it
// said it waits on as its turn ended (auth's GoalRest, on GET /goal as `rest`), with who and what each is
// for where its rest says, linked where there's something to open. A kind this doesn't know says
// nothing, and nor does a rest with none it knows: nothing beside "Asleep" beats a general guess.
import { isAgentId } from "@githost/directory/read";
import { questionLine } from "../home/whole-question.ts";
import {
  commitPath,
  issuePath,
  profilePath,
  pullPath,
  repoPath,
  runPath,
} from "../format.ts";
import {
  atWrote,
  onOf,
  overOn,
  withoutMention,
  type AskedThere,
  type AskWords,
  type On,
} from "./ask-words.ts";
import {
  awaitedWords,
  type AwaitedStands,
  type AwaitedWords,
} from "./awaited.ts";

/** One thing it waits on, by id, as auth keeps it (githost/githost#155). */
export interface RestWhat {
  readonly on: string;
  /** Whose answer or review, or which agent's work; null for checks, a merge or none known. */
  readonly account: number | null;
  /** Where; null for a message, or none known. */
  readonly repoId: number | null;
  /** `issue/12`, `pull/142`, `run/41`, `commit/<sha>`, `message/<id>` for a question asked in one, or a key's ask, `key/r12.3` or `key/a5.3`; null for none. */
  readonly thing: string | null;
  /** The agent said it can't go on without this answer (`send`'s asks); absent: it didn't say. */
  readonly asks?: true | undefined;
  /** When it asked, where it asks: the time of the comment or message. Absent for one kept without: the rest's own. */
  readonly at?: number | undefined;
  /** When whoever it asked wrote back since: it waits for them no more. */
  readonly answeredAt?: number | undefined;
  /** For a review it asked for: what came of it since, by the pull request itself (`restReviewed`). */
  readonly reviewed?: Reviewed | undefined;
}

/** What a review the agent asked for said, or that its pull request is merged, and whether the reader said it. */
export interface Reviewed {
  readonly said: "commented" | "approved" | "changes_requested" | "merged";
  readonly byReader: boolean;
}

/** A pull request of the agent's as it is now: whose review it waits for, and what its reviews said. */
export interface PullNow {
  readonly repoId: number;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly reviewers: readonly number[];
  readonly review: "none" | "commented" | "approved" | "changes_requested";
  /** The reader's own verdict on it; null for none. */
  readonly mine: "approved" | "changes_requested" | "dismissed" | null;
}

/** What the page reads of a rest. A rest kept before `what` was has none. */
export interface RestRead {
  readonly as: "waiting" | "idle" | "stalled";
  readonly on: readonly string[];
  readonly at: number;
  readonly wakeAt: number | null;
  readonly what?: readonly RestWhat[];
}

/** What it asked `reader` in a comment and still waits on. */
const openOn = (w: RestWhat, reader: number | null): On | null =>
  w.asks === true &&
  w.account !== null &&
  w.account === reader &&
  w.answeredAt === undefined
    ? onOf(w.repoId, w.thing)
    : null;

/** It asked `reader` in a message, and still waits on that. */
const openInMessage = (w: RestWhat, reader: number | null): boolean =>
  w.on === "message" &&
  w.asks === true &&
  w.account !== null &&
  w.account === reader &&
  w.answeredAt === undefined;

/** The agent's account says when it asked, and its home when it was sent: two clocks. */
const CLOCKS_MS = 5_000;

const MESSAGE = "message/";

/**
 * The rest with the message each question to `reader` was asked in, by its id, as `message/<id>`. One kept before an agent's
 * account said which gets the newest of `questions` by the time it asked, which may be as late as its turn's end.
 */
export function withMessages(
  rest: RestRead | null,
  questions: readonly { readonly id: string; readonly at: number }[],
  reader: number | null,
): RestRead | null {
  if (rest === null || rest.what === undefined) return rest;
  const what = rest.what.map((w): RestWhat => {
    if (!openInMessage(w, reader) || w.thing !== null) return w;
    const by = (w.at ?? rest.at) + CLOCKS_MS;
    const asked = questions
      .filter((m) => m.at <= by)
      .toSorted((a, b) => b.at - a.at)
      .at(0);
    return asked === undefined ? w : { ...w, thing: MESSAGE + asked.id };
  });
  return { ...rest, what };
}

/** What an agent with no session waits on: the question in a message that its home says nobody has answered (githost#1017). */
export const restOfQuestion = (q: {
  readonly id: string;
  readonly otherId: number;
  readonly at: number;
}): RestRead => ({
  as: "waiting",
  on: ["message"],
  at: q.at,
  wakeAt: null,
  what: [
    {
      on: "message",
      account: q.otherId,
      repoId: null,
      thing: MESSAGE + q.id,
      asks: true,
      at: q.at,
    },
  ],
});

const messageNamed = (thing: string | null): string | null =>
  thing?.startsWith(MESSAGE) === true ? thing.slice(MESSAGE.length) : null;

/** The message a question to `reader` was asked in, by its id; null for anything else, or where it isn't known. */
const messageOf = (w: RestWhat, reader: number | null): string | null =>
  openInMessage(w, reader) ? messageNamed(w.thing) : null;

/** The messages it asked `reader` in and still waits on, by id. */
export const restMessages = (
  rest: RestRead | null,
  reader: number | null,
): readonly string[] =>
  (rest?.what ?? []).flatMap((w) => messageOf(w, reader) ?? []);

/** Where the reader's Inbox says whether they've answered it: none where it asked them nothing in a comment. */
export const restPlaces = (
  rest: RestRead | null,
  reader: number | null,
): readonly On[] =>
  (rest?.what ?? []).flatMap((w) => {
    const on = openOn(w, reader);
    return on === null ? [] : [on];
  });

/**
 * A rest as its reader left it: what they've answered, in a comment or a message, is answered, and what they put away isn't asked,
 * whether or not the agent has read that yet (githost#388).
 */
export function restAsLeft(
  rest: RestRead | null,
  there: readonly AskedThere[],
  reader: number | null,
  /** Whose rest it is, by account id. */
  agent: number,
  /** When they answered each message it asked them in, by its id: only those they have. */
  answered: ReadonlyMap<string, number> = new Map(),
): RestRead | null {
  if (
    rest === null ||
    rest.what === undefined ||
    (there.length === 0 && answered.size === 0)
  )
    return rest;
  const what = rest.what.flatMap((w): RestWhat[] => {
    const on = openOn(w, reader);
    const at = answered.get(messageOf(w, reader) ?? "");
    const over =
      on !== null
        ? overOn(there, on, w.at ?? rest.at, agent)
        : at === undefined
          ? null
          : { at, answered: true };
    if (over === null) return [w];
    return over.answered ? [{ ...w, answeredAt: over.at }] : [];
  });
  const gone = (k: string): boolean =>
    rest.what?.some((w) => w.on === k) === true &&
    !what.some((w) => w.on === k);
  return { ...rest, on: rest.on.filter((k) => !gone(k)), what };
}

/**
 * A rest as its pull requests are now. The agent said whose review it waits for as its turn ended, and hears that the
 * review is in only when it wakes (githost#1028). A review the pull request no longer waits for is over: with what the
 * reviews said, or, where there's none, left out. One waiting on somebody else now waits on them. A pull request the
 * page hasn't read stays as the agent said it.
 */
export function restReviewed(
  rest: RestRead | null,
  pulls: readonly PullNow[],
): RestRead | null {
  if (rest === null || rest.what === undefined) return rest;
  const what = rest.what.flatMap((w): RestWhat[] => {
    if (w.on !== "review") return [w];
    const now = pulls.find(
      (p) => p.repoId === w.repoId && w.thing === `pull/${String(p.number)}`,
    );
    if (now === undefined) return [w];
    const [next] = now.reviewers;
    if (now.state === "open" && next !== undefined)
      return w.account !== null && now.reviewers.includes(w.account)
        ? [w]
        : [{ ...w, account: next }];
    if (now.state === "merged")
      return [{ ...w, reviewed: { said: "merged", byReader: false } }];
    return now.state === "closed" || now.review === "none"
      ? []
      : [
          {
            ...w,
            reviewed: { said: now.review, byReader: now.mine === now.review },
          },
        ];
  });
  return {
    ...rest,
    on: rest.on.filter(
      (k) =>
        k !== "review" ||
        rest.what?.some((w) => w.on === k) !== true ||
        what.some((w) => w.on === k),
    ),
    what,
  };
}

/** A link in a clause. */
export interface RestLink {
  readonly text: string;
  readonly href: string;
}

/**
 * A clause after "Waiting": `words`, then "from" whom where it's someone's answer or review, then `pre`
 * and what it's on, linked, then `after`; for a wake it set, when.
 */
export interface RestClause {
  /** What it waits for, in auth's word (`call`: its goal's Done or Not yet). */
  readonly kind: string;
  readonly words: string;
  readonly from: RestLink | null;
  readonly pre: string;
  readonly on: RestLink | null;
  readonly after: string;
  readonly at: number | null;
  /** Where whoever it's from answers it, linked from the words for them alone; null where the page has nowhere. */
  readonly answerAt: string | null;
  /** How the agent it waits for stands, by its login; null for a person, or where the reader isn't told (./awaited.ts). */
  readonly awaited: (AwaitedWords & { readonly login: string }) | null;
  /** What it asked them in a message, as a line quotes it; null where the reader may not read it, or was asked it themself. */
  readonly question: string | null;
  /** Who has written to it since it began to wait for another agent, and may have settled it (./awaited.ts wroteSince). */
  readonly wrote: RestLink | null;
  /** It wrote to another agent without saying that it asks, and when: a report as often as a question, so no wait is claimed (githost#1161). */
  readonly told: number | null;
}

/** What it asked in a comment, in its words, and that comment's own place on its page. */
export interface SaidThere {
  readonly words: string;
  readonly href: string;
  /** How many paragraphs of that comment `words` leave out. */
  readonly left: number;
}

/** What the page knows of the agents it waits for, each by its account's id; undefined where it knows nothing. */
export interface OfAwaited {
  readonly stands?: (id: number) => AwaitedStands | undefined;
  /** What it asked them in a message. */
  readonly asked?: (id: number) => string | undefined;
  /** What it asked the reader in a comment there, from their own Inbox: all of it, wherever in the comment it stands (githost#1160). */
  readonly askedOn?: (id: number, on: On) => AskWords | null;
  /** Whoever else wrote to it after `since`. */
  readonly wrote?: (id: number, since: number) => number | undefined;
}

export type RestShown =
  | {
      readonly kind: "waiting";
      readonly clauses: readonly RestClause[];
      readonly since: number;
      /** Whose answer it said it can't go on without, by login; null where it hasn't said so. */
      readonly asking: string | null;
      /** What it asked them, and where: its clause alone, for a page that says it while the agent works on. */
      readonly asked:
        | (RestClause & {
            readonly since: number;
            /** The message it asked in, by its id; null for anywhere else, or where it isn't known. */
            readonly message: string | null;
            /** What it asked the reader in a comment, in its words, and that comment's own place; null for anyone else, or where their Inbox has none. */
            readonly said: SaidThere | null;
          })
        | null;
      /**
       * Who it asked, once they've all written back and it hasn't gone on: the last of them, by login, and
       * when. Whether that's the answer is the agent's to say. Null while it still waits for one.
       */
      readonly wroteBack: {
        readonly login: string;
        readonly at: number;
      } | null;
      /**
       * A review it waited for is in, and it hasn't gone on: what the review said, and on which pull request. Null
       * where there's none, or the reader can't be told which.
       */
      readonly reviewed: (Reviewed & { readonly on: RestLink }) | null;
    }
  | { readonly kind: "idle" | "stalled"; readonly since: number };

/** The order its waits are said in: people first, then its own work, then the rest. */
const ORDER = [
  "call",
  "remote_control",
  "review",
  "mention",
  "message",
  "key",
  "check",
  "merge",
  "watch",
  "agent",
  "background",
  "wake",
] as const;

/**
 * Why it rests, as the reader may be told: `who` names an account (its login and its page), `repo` a
 * repository the reader can read (undefined for one they can't, which is then not named at all).
 * Null where there's nothing to say.
 */
export function restWords(
  rest: RestRead,
  who: (
    id: number,
  ) => { readonly login: string; readonly href: string } | undefined,
  repo: (id: number) => string | undefined,
  of: OfAwaited = {},
): RestShown | null {
  if (rest.as !== "waiting") return { kind: rest.as, since: rest.at };
  const what = rest.what ?? [];
  const asks = what.filter((w) => w.asks === true && w.account !== null);
  const asked = asks.find((w) => w.answeredAt === undefined);
  const back = asks.reduce<RestWhat | undefined>(
    (last, w) => ((w.answeredAt ?? 0) > (last?.answeredAt ?? 0) ? w : last),
    undefined,
  );
  const isOver = (w: RestWhat): boolean =>
    w.answeredAt !== undefined || w.reviewed !== undefined;
  // What only somebody who has written back, or reviewed, was asked isn't waited on any more.
  const over = (k: string): boolean => {
    const on = what.filter((w) => w.on === k);
    return on.length > 0 && on.every(isOver);
  };
  const clauseFor = (
    k: (typeof ORDER)[number],
    w: RestWhat | undefined,
  ): RestClause => {
    const person = w?.account == null ? undefined : who(w.account);
    const from =
      person === undefined ? null : { text: person.login, href: person.href };
    const name = w?.repoId == null ? undefined : repo(w.repoId);
    const thing = name === undefined ? null : thingOf(name, w?.thing ?? null);
    const stands = w?.account == null ? undefined : of.stands?.(w.account);
    const writer =
      w?.account == null || !isAgentId(w.account)
        ? undefined
        : of.wrote?.(w.account, w.at ?? rest.at);
    // Its last word to somebody counts for a while without being a question, as one that takes a question back.
    const asks = (k !== "message" && k !== "mention") || w?.asks === true;
    const says =
      stands === undefined
        ? null
        : awaitedWords(stands, writer !== undefined || !asks);
    const wrote = writer === undefined ? undefined : who(writer);
    const clause: RestClause = {
      ...clauseOf(k, from, thing, rest.wakeAt),
      awaited:
        person === undefined || says === null
          ? null
          : { ...says, login: person.login },
      question:
        k === "message" && asks && person !== undefined && w?.account != null
          ? (of.asked?.(w.account) ?? null)
          : null,
      wrote:
        wrote === undefined || !asks
          ? null
          : { text: wrote.login, href: wrote.href },
      told:
        asks || w?.account == null || !isAgentId(w.account)
          ? null
          : (w.at ?? rest.at),
    };
    return k === "key"
      ? {
          ...clause,
          answerAt: askPage(w?.thing ?? null, w?.account ?? null, who, name),
        }
      : clause;
  };
  const clauses = ORDER.filter((k) => rest.on.includes(k) && !over(k)).map(
    (k) =>
      clauseFor(
        k,
        what.find((x) => x.on === k && !isOver(x)),
      ),
  );
  const askedKind = ORDER.find((k) => k === asked?.on);
  const askedClause =
    askedKind === undefined ? null : clauseFor(askedKind, asked);
  const askedPlace =
    askedKind === "mention" && asked !== undefined
      ? onOf(asked.repoId, asked.thing)
      : null;
  const said =
    askedPlace === null || asked?.account == null
      ? null
      : (of.askedOn?.(asked.account, askedPlace) ?? null);
  const line = ((): SaidThere | null => {
    const on = askedClause?.on ?? null;
    if (said === null || on === null || asked?.account == null) return null;
    const { words, left } = questionLine(said.words, said.whole);
    return {
      words: withoutMention(words, who(asked.account)?.login ?? ""),
      href: atWrote(on.href, said.wrote),
      left,
    };
  })();
  const writer =
    asked !== undefined || back === undefined || back.account === null
      ? undefined
      : who(back.account);
  const wroteBack =
    writer === undefined || back?.answeredAt === undefined
      ? null
      : { login: writer.login, at: back.answeredAt };
  const reviewed = what.reduce<
    Extract<RestShown, { kind: "waiting" }>["reviewed"]
  >((first, w) => {
    if (first !== null || w.reviewed === undefined) return first;
    const { on } = clauseFor("review", w);
    return on === null ? null : { ...w.reviewed, on };
  }, null);
  return clauses.length === 0 && wroteBack === null && reviewed === null
    ? null
    : {
        kind: "waiting",
        clauses,
        since: rest.at,
        asking:
          asked === undefined || asked.account === null
            ? null
            : (who(asked.account)?.login ?? null),
        asked:
          askedClause === null
            ? null
            : {
                ...askedClause,
                since: asked?.at ?? rest.at,
                message:
                  askedKind === "message"
                    ? messageNamed(asked?.thing ?? null)
                    : null,
                said: line,
              },
        wroteBack,
        reviewed,
      };
}

/**
 * The rest of one that says its goal is done: an answer from another agent isn't waited for any more, whether or not it
 * took its question back (githost#1148). What it asked a person is still theirs to answer.
 */
export function restOnceDone(rest: RestShown | null): RestShown | null {
  if (rest?.kind !== "waiting") return rest;
  const { asking } = rest;
  return {
    ...rest,
    clauses: rest.clauses.filter(
      (c) =>
        !(
          (c.kind === "message" || c.kind === "mention") &&
          c.from?.text.includes("/") === true
        ),
    ),
    asking: asking?.includes("/") === true ? null : asking,
  };
}

/** An ask of a repository's or an account's, in a rest's `thing`. */
const KEY_ASK = /^key\/([ra])(\d+)\.(\d+)$/;

/**
 * The page an ask for a key is answered on: the repository's, the asked person's own, or their organization's. Null
 * where the reader can't be told whose it is.
 */
function askPage(
  thing: string | null,
  asked: number | null,
  who: (id: number) => { readonly login: string } | undefined,
  repo: string | undefined,
): string | null {
  const [, kind, scope, id] = KEY_ASK.exec(thing ?? "") ?? [];
  if (scope === undefined || id === undefined) return null;
  const page = "/settings/keys/asks/" + id;
  if (kind === "r") return repo === undefined ? null : repoPath(repo) + page;
  if (Number(scope) === asked) return page;
  const org = who(Number(scope))?.login;
  return org === undefined ? null : "/orgs/" + encodeURIComponent(org) + page;
}

interface Thing {
  readonly kind: "issue" | "pull" | "run" | "commit" | "live" | "repo";
  /** Where a commit is to go out to. */
  readonly to?: string | undefined;
  readonly link: RestLink;
}

function thingOf(repo: string, thing: string | null): Thing {
  const [kind = "", id = "", oid = ""] = (thing ?? "").split("/");
  if (kind === "live" && /^[0-9a-f]{40}$/.test(oid))
    return {
      kind,
      to: decodeURIComponent(id),
      link: {
        text: `${oid.slice(0, 7)} in ${repo}`,
        href: commitPath(repo, oid),
      },
    };
  if ((kind === "issue" || kind === "pull") && /^\d+$/.test(id))
    return {
      kind,
      link: {
        text: `${repo}#${id}`,
        href: (kind === "pull" ? pullPath : issuePath)(repo, id),
      },
    };
  if (kind === "run" && /^\d+$/.test(id))
    return {
      kind,
      link: {
        text: `a run in ${repo}`,
        href: runPath(repo, id),
      },
    };
  if (kind === "commit" && /^[0-9a-f]{7,64}$/.test(id))
    return {
      kind,
      link: {
        text: `${id.slice(0, 7)} in ${repo}`,
        href: commitPath(repo, id),
      },
    };
  return { kind: "repo", link: { text: repo, href: repoPath(repo) } };
}

function clauseOf(
  k: (typeof ORDER)[number],
  from: RestLink | null,
  thing: Thing | null,
  wakeAt: number | null,
): RestClause {
  const on = thing?.link ?? null;
  const c = (
    words: string,
    f: RestLink | null = null,
    o: { pre: string; on: RestLink | null; after?: string } = {
      pre: " on ",
      on,
    },
  ): RestClause => ({
    kind: k,
    words,
    from: f,
    pre: o.pre,
    on: o.on,
    after: o.after ?? "",
    at: null,
    answerAt: null,
    awaited: null,
    question: null,
    wrote: null,
    told: null,
  });
  switch (k) {
    case "call":
      return c("for an answer about its goal", from, { pre: "", on: null });
    case "review":
      return c("for a review", from);
    case "mention":
    case "message":
      return from !== null
        ? c("for an answer", from)
        : c(
            k === "message"
              ? "for an answer to a message"
              : "for an answer to a mention",
          );
    case "key":
      return c("for a key", from, { pre: " to use in ", on });
    case "remote_control":
      return c("for you in the Claude app", null, { pre: "", on: null });
    case "check":
      return c("for checks to finish");
    case "merge":
      return c("in the merge queue", null, { pre: " with ", on });
    case "watch":
      return thing?.kind === "run"
        ? c("for", null, { pre: " ", on, after: " to finish" })
        : thing?.kind === "issue" || thing?.kind === "pull"
          ? c("for", null, { pre: " ", on, after: " to close" })
          : thing?.kind === "live"
            ? c("for", null, {
                pre: " ",
                on,
                after: ` to go out to ${thing.to ?? "production"}`,
              })
            : c("on something it's watching", null, { pre: ": ", on });
    case "agent":
      return from === null
        ? c("for an agent to finish its work", null, { pre: "", on: null })
        : c("for", null, { pre: " ", on: from, after: " to finish its goal" });
    case "background":
      return c("for a task of its own to finish", null, { pre: "", on: null });
    case "wake":
      return {
        ...c("to wake itself", null, { pre: "", on: null }),
        at: wakeAt,
      };
  }
}

/** The accounts a rest names, for the page's one read of names. */
export const restIds = (rest: RestRead | null): number[] =>
  (rest?.what ?? []).flatMap((w) => {
    const [, kind, scope] = KEY_ASK.exec(w.thing ?? "") ?? [];
    return [
      ...(w.account === null ? [] : [w.account]),
      // Whose key it asked for: an organization's ask is answered on the organization's page.
      ...(kind === "a" ? [Number(scope)] : []),
    ];
  });

/** The repositories a rest names, for the page's one read of names. */
export const restRepos = (rest: RestRead | null): number[] =>
  (rest?.what ?? []).flatMap((w) => (w.repoId === null ? [] : [w.repoId]));

/**
 * A rest as its page shows it, with `who` the page's names, and `repo` the repositories its reader can
 * read, by id: undefined for one they can't, and what's in it is then left out, so nobody learns from
 * here that it exists. A page that hasn't asked which they read leaves `repo` out, and names none.
 */
export function restShown(
  rest: RestRead | null,
  who: (id: number) => string,
  repo: (id: number) => string | undefined = () => undefined,
  of?: OfAwaited,
): RestShown | null {
  if (rest === null) return null;
  return restWords(
    rest,
    (id) => {
      const login = who(id);
      // Not in the page's names: "someone", or the bare id where the names read had none.
      if (login === "someone" || /^\d+$/.test(login)) return undefined;
      return { login, href: profilePath(login) };
    },
    repo,
    of,
  );
}

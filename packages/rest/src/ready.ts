// `GET /user/ready` (githost's own): what's ready for the caller, a person or an agent, from their own
// Inbox's GET /ready. It's the one read of it: Home lists it, and an agent's wake reads the same asks,
// so a page and a wake can't disagree. The newest asked comes first, whatever its kind (githost#793).
//
// The Inbox knows each ask's repository by id, as it was when the ask arrived. Whether the caller
// still reads it, and whether it's archived since, is the repository's now, so one merged read asks
// (ReadsClient.readable): a repository the caller no longer reads drops out, and in an archived one
// only what archiving leaves open still asks (an invitation, a key). An owner whose repositories
// couldn't be read just now keeps its asks, but says nothing of them beyond their kind and when, as a
// thread does (repo's threads-named.ts): the caller may have lost the repository since. An invitation
// to a repository always says what it is, for as long as the repository is there: it's how someone who can't
// read it yet is told of it.
//
// Each ask says who asked it (`by`), as the Inbox keeps it.
//
// Calls: the Inbox's GET /ready, then the merged reads' readable for the page's repositories (≤ 20,
// within MAX_READABLE), none when no ask names one, beside the names of the caller and of whoever
// asked or mentioned them and of the repositories they're invited to, none when there's nobody and none (3).

import {
  anchorOf,
  passageFor,
  subjectLinks,
} from "@githost/github-shapes/notifications";
import { iso } from "@githost/github-shapes/time";
import type { AgentOwner } from "@githost/github-shapes/users";
import {
  isAskKind,
  ready as inboxReady,
  type AskKind,
  type ReadyAnswer,
  type ReadyAsk,
  type ReadyStep,
} from "@githost/repo/inbox";
import { readable, type ReadableAnswer } from "@githost/repo/reads";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, signedIn, type Names } from "./names.ts";

/** Each function's subrequests at most. */
export const BOUNDS = { listReady: 3 };

/** Where an ask with no page to open is read, as a thread's is. */
const INBOX_PAGE = "/notifications";

/** The most asks one read gives (the Inbox's MAX_READY). */
export const READY_MAX = 20;

/** `?limit=&kinds=&since=`, `since` in ms (api parses ISO 8601). */
export interface ReadyQuery {
  /** At most this many asks, 1 to READY_MAX; READY_MAX when absent. */
  readonly limit?: number | undefined;
  /** Only these kinds; every kind when absent. */
  readonly kinds?: readonly string[] | undefined;
  /** Only what became ready after it. */
  readonly since?: number | undefined;
  /** Only what somebody waits on the caller for, every one up to `limit`: Home's, which the public API doesn't take. */
  readonly waiting?: true | undefined;
}

/** Kinds as the Inbox has them; 422 for one it doesn't, rather than an empty list. */
function kindsOf(asked: readonly string[] | undefined): AskKind[] | undefined {
  if (asked === undefined) return undefined;
  return asked.map((k) => {
    if (!isAskKind(k)) throw invalid("kinds names one that isn't a kind: " + k);
    return k;
  });
}

/** What a repository's ask may still be: an invitation or a key outlasts archiving, nothing else. */
const asksWhenArchived = (ask: ReadyAsk): boolean =>
  ask.kind === "invitation" || ask.kind === "key";

/** A repository as an ask names it. */
interface ReadyRepo {
  readonly id: number;
  readonly full_name: string;
  readonly html_url: string;
  readonly visibility: string;
  readonly archived: boolean;
}

/** The caller's login, and those of who asked and who wrote, to name them and quote the words that mention the caller. */
interface Said {
  readonly reader: string | undefined;
  readonly names: Names | undefined;
}

/** Another's question on the same issue or pull request. */
interface AlsoAsking {
  /** Null where their account is gone. */
  readonly by: string | null;
  readonly agent_owner: AgentOwner | null;
  readonly asked_at: string | null;
  /** Null where its words aren't kept. */
  readonly quote: string | null;
  /** The page opened at the question. */
  readonly html_url: string;
}

function askShape(
  origin: string,
  a: ReadyAsk,
  fullName: string | null,
  said: Said,
): {
  readonly kind: AskKind;
  /** Its thread in the caller's notifications, to mark read or done; null where it has none, or it isn't known here. */
  readonly thread_id: string | null;
  readonly reason: string;
  readonly subject: {
    readonly title: string;
    readonly type: string;
    readonly url: string | null;
    readonly html_url: string;
  };
  readonly ready_since: string | null;
  /** Whose act asked it; null where that isn't known, or their account is gone. */
  readonly by: string | null;
  /** Where an agent asked it, who has that agent; null for a person, and where that isn't known. */
  readonly agent_owner: AgentOwner | null;
  /** The newest words there that @mention the caller, until they've read them (a question: until it's answered), and who wrote them. */
  readonly mention: {
    /** Null where their account is gone. */
    readonly author: string | null;
    readonly quote: string;
    /** All of what was written, and how many paragraphs it had: `text` may be only its beginning. Absent where only the quote was kept. */
    readonly whole?:
      | { readonly text: string; readonly paragraphs: number }
      | undefined;
    /** The page they're on, opened at them. */
    readonly html_url: string;
  } | null;
  /** Everybody else whose question waits on the caller there too, the newest first (githost#1162): what the caller writes there answers them all. */
  readonly also_asking: readonly AlsoAsking[];
  /** Read already, and still waiting on the caller. */
  readonly read: boolean;
  /** A person who mentioned the caller, or an agent that can't go on without them, waits for their answer there. */
  readonly asks: boolean;
  /** A review the caller gave, theirs to give again because the pull request's author replied. */
  readonly replied: boolean;
  /** A `permission`'s: what kind of step the agent asks to take, the command or file, and whether it has stopped for the answer. */
  readonly step: ReadyStep | null;
} {
  const { reader, names } = said;
  const links = subjectLinks(origin, fullName, a.subject.type, a.subject.url);
  const asker = a.by === null ? undefined : names?.accounts.get(a.by);
  const mentions = a.mentions.flatMap((m) => {
    const quote =
      reader === undefined ? undefined : passageFor(m.passages, reader);
    return quote === undefined
      ? []
      : [
          {
            by: m.by,
            author: names?.accounts.get(m.by)?.login ?? null,
            quote,
            ...(m.whole === undefined ? {} : { whole: m.whole }),
            html_url: links.html_url + anchorOf(m.wrote),
          },
        ];
  });
  const others = a.others ?? [];
  // Another's words are said as theirs, below.
  const [first] = mentions.filter((m) => !others.some((o) => o.by === m.by));
  return {
    kind: a.kind,
    thread_id: a.thread === undefined ? null : String(a.thread),
    reason: a.reason,
    subject: {
      title: a.subject.title,
      type: a.subject.type,
      ...links,
    },
    ready_since: iso(a.at),
    by: asker?.login ?? null,
    agent_owner: asker?.owner ?? null,
    mention:
      first === undefined
        ? null
        : {
            author: first.author,
            quote: first.quote,
            ...(first.whole === undefined ? {} : { whole: first.whole }),
            html_url: first.html_url,
          },
    also_asking: others.map((o) => {
      const by = names?.accounts.get(o.by);
      const said = mentions.find((m) => m.by === o.by);
      return {
        by: by?.login ?? null,
        agent_owner: by?.owner ?? null,
        asked_at: iso(o.at),
        quote: said?.quote ?? null,
        html_url:
          said?.html_url ??
          links.html_url + (o.wrote === undefined ? "" : anchorOf(o.wrote)),
      };
    }),
    read: a.read,
    asks: a.asks,
    replied: a.replied === true,
    step: a.step,
  };
}

/** An ask whose repository couldn't be checked: its kind, its reason and when, and nothing of who or what. */
const hidden = (origin: string, a: ReadyAsk): ReadyAsk => ({
  ...a,
  subject: { type: a.subject.type, title: "", url: origin + INBOX_PAGE },
  by: null,
  mentions: [],
  others: undefined,
  asks: false,
  step: null,
});

export type ReadyItem = ReturnType<typeof askShape>;

/** A kind in one repository (or none: the account's own), the newest asked first. */
export interface ReadyGroupShape {
  readonly kind: AskKind;
  readonly repository: ReadyRepo | null;
  readonly asks: readonly ReadyItem[];
  /** More of this kind wait in this repository than the group shows. */
  readonly more: boolean;
}

export interface ReadyShape {
  readonly groups: readonly ReadyGroupShape[];
  /** Groups past these weren't read. Never a count. */
  readonly more: boolean;
  /** With `waiting`: on how many issues and pull requests the caller reads something is unread that's for them, and nobody says they wait: a mention, or anything written on one assigned to them. */
  readonly mentioned?: number | undefined;
  /** With `waiting`: the newest of those, in the words that mention the caller, or its first ones; at most the Inbox's 3. */
  readonly news?: readonly MentionNews[] | undefined;
}

/** Something unread for the caller that nobody says they wait on. */
export interface MentionNews {
  readonly title: string;
  readonly author: string;
  /** Null where they only assigned it, or where what they wrote doesn't name the caller. */
  readonly quote: string | null;
  /** All that's unread is that they assigned it to the caller. */
  readonly assigned: boolean;
  /** The page the words are on, opened at them. */
  readonly html_url: string;
  /** When they wrote it, or assigned it; null where that isn't known. */
  readonly at: string | null;
}

/** The repositories the caller reads now, by id; and which couldn't be asked. */
interface Readable {
  readonly found: ReadonlyMap<number, ReadableAnswer["found"][number]["repo"]>;
  readonly unread: ReadonlySet<number>;
}

/** The calls it's made of, as a front makes them: rest with its Deps, mcp with a claim for each. */
export interface ReadyPort {
  readonly ready: (q: {
    readonly limit: number;
    readonly since: number | undefined;
    readonly times: true;
    readonly kinds: readonly AskKind[] | undefined;
    readonly waiting: true | undefined;
  }) => Promise<ReadyAnswer>;
  readonly readable: (ids: readonly number[]) => Promise<ReadableAnswer>;
  /** The caller. */
  readonly accountId: number;
  /**
   * Accounts' logins, to say who asked and quote the words that mention the caller, and the names of
   * repositories the caller is invited to, for the page that asks. Undefined where a front shows none of it.
   */
  readonly names:
    | ((ids: readonly number[], repoIds: readonly number[]) => Promise<Names>)
    | undefined;
}

/** Which of `ids` the caller reads now: one merged read, or none for none. */
async function readableAmong(
  port: ReadyPort,
  ids: readonly number[],
): Promise<Readable> {
  if (ids.length === 0) return { found: new Map(), unread: new Set() };
  const answer = await port.readable(ids);
  return {
    found: new Map(answer.found.map((f) => [f.repo.repoId, f.repo])),
    unread: new Set(answer.unread.ids),
  };
}

/**
 * `GET /user/ready`: what's ready for the caller, by the Inbox's order. 401 for an anonymous caller,
 * before any call. Calls: Inbox ready, then merged reads' readable and the
 * directory's names (3).
 */
export async function listReady(
  deps: Deps,
  q: ReadyQuery,
): Promise<ReadyShape> {
  const { accountId } = signedIn(deps);
  return readyThrough(
    deps.origin,
    {
      ready: (asked) => inboxReady(deps.inbox, { accountId }, asked),
      readable: (ids) => readable(deps.reads, { names: [], ids }),
      accountId,
      names: (ids, repoIds) => namesOf(deps, repoIds, ids),
    },
    q,
  );
}

/** listReady through a port: the one rule of what's shown, whoever makes the calls: 2, and a third for names. */
export async function readyThrough(
  origin: string,
  port: ReadyPort,
  q: ReadyQuery,
): Promise<ReadyShape> {
  const kinds = kindsOf(q.kinds);
  const limit = q.limit ?? READY_MAX;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > READY_MAX)
    throw invalid("limit must be 1 to " + String(READY_MAX));
  const answer = await port.ready({
    limit,
    since: q.since,
    times: true,
    kinds,
    waiting: q.waiting,
  });
  const ids = [
    ...new Set([
      ...answer.groups.flatMap((g) => (g.repoId === null ? [] : [g.repoId])),
      ...(answer.mentioned ?? []),
    ]),
  ];
  const people = [
    ...answer.groups.flatMap((g) => g.asks),
    ...(answer.news ?? []).map((n) => n.ask),
  ].flatMap((a) => [
    ...(a.by === null ? [] : [a.by]),
    ...a.mentions.map((m) => m.by),
    ...(a.others ?? []).map((o) => o.by),
  ]);
  people.push(...(answer.news ?? []).flatMap((n) => n.said?.by ?? []));
  const invitedTo = answer.groups.flatMap((g) =>
    g.kind === "invitation" && g.repoId !== null ? [g.repoId] : [],
  );
  const [{ found, unread }, names] = await Promise.all([
    readableAmong(port, ids),
    // The caller's own login picks the passage that mentions them: asked only when somebody is to be named.
    people.length === 0 && invitedTo.length === 0
      ? undefined
      : port.names?.([port.accountId, ...people], invitedTo),
  ]);
  const said: Said = {
    reader: names?.accounts.get(port.accountId)?.login,
    names,
  };
  const groups = answer.groups.flatMap((g): ReadyGroupShape[] => {
    if (g.repoId === null)
      return [
        {
          kind: g.kind,
          repository: null,
          asks: g.asks.map((a) => askShape(origin, a, null, said)),
          more: g.more,
        },
      ];
    const r = found.get(g.repoId);
    // Not read now: gone, or no longer the caller's to read. An invitation to it says so all the same.
    if (r === undefined) {
      const invited = g.kind === "invitation";
      if (!invited && !unread.has(g.repoId)) return [];
      // The caller can't read it yet, so it isn't given as a repository; its name is only for the page that asks.
      const to = invited ? names?.repos.get(g.repoId) : undefined;
      // The repository was deleted since: there's nothing to accept. Restored, it asks again (githost#388).
      if (invited && names !== undefined && to === undefined) return [];
      const invitedName = to === undefined ? null : to.owner + "/" + to.name;
      return [
        {
          kind: g.kind,
          repository: null,
          asks: g.asks.map((a) =>
            askShape(
              origin,
              invited ? { ...a, mentions: [] } : hidden(origin, a),
              invitedName,
              said,
            ),
          ),
          more: g.more,
        },
      ];
    }
    const asks = r.archived ? g.asks.filter(asksWhenArchived) : g.asks;
    if (asks.length === 0) return [];
    const fullName = r.ownerLogin + "/" + r.name;
    return [
      {
        kind: g.kind,
        repository: {
          id: r.repoId,
          full_name: fullName,
          html_url: origin + "/" + fullName,
          visibility: r.visibility,
          archived: r.archived,
        },
        asks: asks.map((a) => askShape(origin, a, fullName, said)),
        more: g.more && !r.archived,
      },
    ];
  });
  return {
    groups,
    more: answer.more,
    ...(answer.mentioned === undefined
      ? {}
      : {
          mentioned: answer.mentioned.filter(
            (id) => found.get(id)?.archived === false,
          ).length,
          // Only what the caller reads now: a repository that couldn't be asked says nothing of who wrote or what.
          news: (answer.news ?? []).flatMap(
            ({ repoId, ask, said: wrote }): MentionNews[] => {
              const r = found.get(repoId);
              if (r === undefined || r.archived) return [];
              const { subject, mention, by } = askShape(
                origin,
                ask,
                r.ownerLogin + "/" + r.name,
                said,
              );
              const [newest] = ask.mentions;
              // On what's theirs, words that name nobody are for them too. Elsewhere, what's unread may name only
              // others: then it says who wrote, and nothing they said to the caller.
              const shown =
                mention ??
                (wrote === undefined
                  ? ask.kind === "assigned"
                    ? { author: by, quote: null, html_url: subject.html_url }
                    : newest === undefined
                      ? null
                      : {
                          author: names?.accounts.get(newest.by)?.login ?? null,
                          quote: null,
                          html_url: subject.html_url + anchorOf(newest.wrote),
                        }
                  : wrote.words === ""
                    ? null
                    : {
                        author: names?.accounts.get(wrote.by)?.login ?? null,
                        quote: wrote.words,
                        html_url: subject.html_url + anchorOf(wrote.wrote),
                      });
              return shown === null || shown.author === null
                ? []
                : [
                    {
                      title: subject.title,
                      author: shown.author,
                      quote: shown.quote,
                      assigned: ask.kind === "assigned" && wrote === undefined,
                      html_url: shown.html_url,
                      at:
                        ask.at === undefined
                          ? null
                          : new Date(ask.at).toISOString(),
                    },
                  ];
            },
          ),
        }),
  };
}

// What someone asked of the person by name and waits for (githost#386), as `GET /user/ready` answers it
// (@githost/rest/ready): their own Inbox's live asks, in repositories they read now, and in an archived one only what
// can still be answered. Three calls, whatever they lead. Home puts them in one list with the agents that wait for
// them (./waiting.ts). What's gone wrong (a failed build, an account's notice) is Home's own first part (./answer.ts).
//
// Only what stands still until they act (githost#388): an issue assigned to them, or a mention that nobody waits for an
// answer to, is news, and stays on Notifications.

import { failureLine } from "@githost/lib/failure-line";
import {
  listReady,
  type ReadyItem,
  type ReadyShape,
} from "@githost/rest/ready";
import { SubrequestBudgetExceeded } from "../budget.ts";
import { agentShown } from "../format.ts";
import { localOf } from "../inbox/subject.ts";
import { fromMention, wholeTo, withoutMention } from "../account/ask-words.ts";
import type { Whole } from "./whole-question.ts";
import type { Services } from "../services/request";

/** The asks read, the newest; past them Home says that more wait. The calls are the same however many they are. */
const READY_READ = 20;

/** Each kind asked by name: what it says beside its title when nobody is known to have asked, and its one act. */
const ASKED = {
  review: { words: "asks for your review", act: "Review" },
  // Their own pull request, once reviewed: theirs until they answer the changes, or it's merged (githost#388).
  changes: { words: "changes requested on your pull request", act: "Open" },
  approved: { words: "your pull request, approved", act: "Open" },
  approval: { words: "a run to approve", act: "Approve" },
  key: { words: "asks for a key", act: "Give a key" },
  // A computer one of their agents was used on: whether it's theirs, and then whether transcripts from it come to
  // githost (githost#481, githost#916). Its words are computerWords.
  transcripts: { words: "", act: "Check" },
  // An agent's step, asked while it goes on (githost#918): its words say what kind (./waiting.ts).
  permission: { words: "asks you to allow a step", act: "Answer" },
  invitation: { words: "an invitation", act: "Accept" },
  mention: { words: "mentions you", act: "Open" },
  ask: { words: "for you", act: "Open" },
} as const;
type Asked = keyof typeof ASKED;

/** A review the reader gave, back with them: not a first request (githost#157). What was said is on its page. */
const REPLIED = "its author replied to your review";

/** The kinds Home asks for. */
const KINDS = Object.keys(ASKED);

/** The same, once it's known who asked (githost#388): a kind that isn't here keeps its words above. */
const ASKED_BY: Partial<Record<Asked, (who: string) => string>> = {
  review: (who) => `${who} asks for your review`,
  changes: (who) => `${who} asked for changes on your pull request`,
  approved: (who) => `${who} approved your pull request`,
  // Whoever set the run off, who may not know it waits for somebody: so nothing says they asked.
  approval: (who) => `a run to approve, from ${who}`,
  key: (who) => `${who} asks for a key`,
  invitation: (who) => `${who} invited you`,
  mention: (who) => `${who} mentions you`,
};

/** A mention whose sender said they can't go on without an answer, as Notifications says it too (githost#793). */
const NEEDS_ANSWER = "needs your answer";

/** What an ask says: with who asked, unless nobody is known to, or it was the reader's own act. */
function wordsOf(
  kind: Asked,
  by: string | null,
  viewer: string | null,
  answer: boolean,
): string {
  if (by === null || by === viewer)
    return answer ? NEEDS_ANSWER : ASKED[kind].words;
  const owner = by.includes("/") ? by.slice(0, by.indexOf("/")) : undefined;
  if (answer) return `${agentShown(by, owner)} ${NEEDS_ANSWER}`;
  return ASKED_BY[kind]?.(agentShown(by, owner)) ?? ASKED[kind].words;
}
const isAsked = (kind: string): kind is Asked => Object.hasOwn(ASKED, kind);

/** One thing asked of the person, as Home says it. */
export interface ReadyLine {
  readonly kind: Asked;
  /** Its notification, where the reader may put the line away: nobody waits for an answer to it (githost#1173). */
  readonly thread?: string | undefined;
  readonly words: string;
  readonly act: string;
  readonly title: string;
  /** Who asked, by login; null where nobody is known to have, or it was the reader's own act. */
  readonly who: string | null;
  /** It's an organization's agent that asked. */
  readonly organizations?: true | undefined;
  /** Since when it has waited; null where that isn't known. */
  readonly since: number | null;
  /** The question, in the words of who asked it, for as long as it waits on them (githost#157, #793). */
  readonly quote: string | null;
  /** All that was written there, where somebody waits for the answer. */
  readonly whole?: Whole | undefined;
  /** Everybody else who waits for an answer there, the newest first; undefined for nobody. */
  readonly also?: readonly AlsoAsked[] | undefined;
  /** The step an agent asks its reader to allow. */
  readonly step: ReadyItem["step"];
  /** `owner/name`, or null for an invitation to one they can't read yet. */
  readonly repo: string | null;
  readonly repoId: number | null;
  /** Several computers by one name, and `since` is the newest's; undefined for anything else. */
  readonly several?: true | undefined;
  /** A computer's name, for a question about one. */
  readonly name?: string | undefined;
  /** Where it's done: a question's own comment, a review's changes. */
  readonly href: string;
}

/** Somebody else's question on the same issue or pull request (githost#1162). */
export interface AlsoAsked {
  /** By login; null where their account is gone. */
  readonly who: string | null;
  readonly since: number | null;
  /** Null where its words aren't kept. */
  readonly quote: string | null;
  readonly href: string;
}

/** An agent that can't go on without the reader's answer, and where it asked. */
export interface Question {
  readonly login: string;
  readonly title: string;
  readonly href: string;
  /** It asks for a look at this pull request, and no question. */
  readonly review?: true | undefined;
}

/** Something unread for them that nobody says they wait on. */
export interface News {
  readonly who: string;
  /** Null where they only assigned it, or wrote words that don't name the reader. */
  readonly quote: string | null;
  /** They only assigned it to the reader. */
  readonly assigned: boolean;
  readonly title: string;
  readonly href: string;
  /** Null where that isn't known. */
  readonly at: number | null;
}

/** What's ready: Home's lines, and whether more waits than these. */
export interface Ready {
  readonly lines: readonly ReadyLine[];
  readonly more: boolean;
  /** On how many issues and pull requests something is unread for them, a mention or anything on one assigned to them, where nobody says they wait for an answer. */
  readonly mentioned: number;
  /** The newest of those, each with who wrote and how their words begin: a question may be among them. */
  readonly news: readonly News[];
  /** An ask's repository couldn't be checked just now, so it has no title and isn't a line: Home says so. */
  readonly partial: boolean;
  /**
   * The agents that asked and can't go on without the reader's answer, each with the first thing it asked: of every ask
   * read, shown or not, with a session or none (githost#157). An agent that has only a token says it nowhere else.
   */
  readonly asking: readonly Question[];
  /** Every ask was read, so nobody who asked is missing from `asking`. */
  readonly whole: boolean;
}

/** What's ready for the viewer: the Inbox, then the repositories its asks are in and who wrote to them (3), none for a stranger. */
export async function readReady(
  s: Services,
  viewer: string | null,
): Promise<Ready> {
  if (s.viewerId === null)
    return {
      lines: [],
      more: false,
      mentioned: 0,
      news: [],
      partial: false,
      asking: [],
      whole: true,
    };
  return s.withSeal(async (on) => {
    s.budget.spend("inbox ready");
    s.budget.spend("repo reads readable");
    s.budget.spend("directory names of who mentioned them");
    return readyOf(
      await listReady(await s.rest(on), {
        limit: READY_READ,
        kinds: KINDS,
        waiting: true,
      }),
      viewer,
    );
  });
}

/**
 * What agents asked the viewer and can't go on without, for a list of agents (3); "unread" where that failed. A review
 * that an agent of `reader`'s own asks for, or an organization's, is among them, as in Home's Waiting for you
 * (githost#981). Another person's agent may only want an opinion.
 */
export async function readQuestions(
  s: Services,
  reader: string,
): Promise<readonly Question[] | "unread"> {
  try {
    const { asking, lines } = await readReady(s, null);
    return [...asking, ...reviewsIn(lines, reader)];
  } catch (e) {
    if (e instanceof SubrequestBudgetExceeded) throw e;
    console.error(failureLine("agents: what's asked of the viewer failed", e));
    return "unread";
  }
}

/** The first review each of `reader`'s own agents asks for, or an organization's. */
export function reviewsIn(
  lines: readonly Pick<
    ReadyLine,
    "kind" | "who" | "organizations" | "title" | "href"
  >[],
  reader: string,
): readonly Question[] {
  const mine = `${reader}/`.toLowerCase();
  const first = new Map<string, Question>();
  for (const { kind, who, organizations, title, href } of lines)
    if (
      kind === "review" &&
      who?.includes("/") === true &&
      (organizations === true || who.toLowerCase().startsWith(mine)) &&
      !first.has(who)
    )
      first.set(who, { login: who, title, href, review: true });
  return [...first.values()];
}

/** The computer's name in its question, as auth titles it (auth's machine-actor.ts), or did before it asked whose the computer is. */
const NAMED = [
  // By a name it says, "as" one they've named themselves does (githost/githost#928).
  /^Another computer says it's (.*?)(?:, as .* does)?\. Is it yours\?$/s,
  /^Is (.*) yours\?$/s,
  /^Transcripts from (.*)$/s,
];
const nameIn = (title: string): string => {
  for (const named of NAMED) {
    const name = named.exec(title)?.[1];
    if (name !== undefined) return name;
  }
  return title;
};
const isAnother = (title: string): boolean => NAMED[0]?.test(title) === true;

/** What a computer's question asks: whose it is comes before anything about transcripts (githost#916). */
const titleOf = (title: string): string =>
  isAnother(title) ? title : `Is ${nameIn(title)} yours?`;

/** What it says under that: the name is the computer's own word, so it says only that one has it. */
const computerWords = (agent: string | null, another: boolean): string =>
  `${agent?.split("/").at(-1) ?? "One of your agents"} was used on a computer with this name. ` +
  (another
    ? "It can be the one you know, if Claude Code was set up again there. "
    : "") +
  "If you don't recognize it, its page says what to do. If it's yours, choose whether transcripts from it come to githost.";

/** Where a person's computers are listed, each with what tells it from the others. */
const COMPUTERS = "/settings/runners";

/**
 * Several computers with one name ask the same thing, so they're one line, where the first of them stood: it says how
 * many, when the newest turned up, and opens the list of them. Answered, the line counts one fewer. Where not all were
 * read (`more`), it says several (githost#481).
 */
function folded(lines: readonly ReadyLine[], more: boolean): ReadyLine[] {
  const alike = new Map<string, ReadyLine[]>();
  const keyOf = (l: ReadyLine): string => nameIn(l.title).toLowerCase();
  for (const l of lines)
    if (l.kind === "transcripts")
      alike.set(keyOf(l), [...(alike.get(keyOf(l)) ?? []), l]);
  return lines.flatMap((l) => {
    const same = l.kind === "transcripts" ? (alike.get(keyOf(l)) ?? []) : [];
    if (same.length <= 1) return [l];
    if (same[0] !== l) return [];
    const times = same.flatMap((s) => s.since ?? []);
    return [
      {
        ...l,
        title: `${more ? "Several" : String(same.length)} computers say they're ${nameIn(l.title)}. Are they all yours?`,
        words:
          "Your agents were used on each. They can be one computer, if Claude Code was set up again there. If you don't recognize one, its page says what to do. For each that's yours, choose whether transcripts from it come to githost.",
        since: times.length === 0 ? null : Math.max(...times),
        several: true,
        href: COMPUTERS,
      },
    ];
  });
}

/** As many of the computers' names as their one line says. */
const NAMES_SAID = 2;

/**
 * Computers with several names are one line too: each asks the same thing, nothing waits on any of them, and somebody
 * whose agents run in containers they throw away has many (githost#916). The newest is named first.
 */
function together(lines: readonly ReadyLine[]): ReadyLine[] {
  const asking = lines
    .filter((l) => l.kind === "transcripts")
    .toSorted((a, b) => (b.since ?? 0) - (a.since ?? 0));
  const newest = asking[0];
  if (newest === undefined || asking.length === 1) return [...lines];
  const names = asking.slice(0, NAMES_SAID).map((l) => l.name ?? l.title);
  const others = asking.length - names.length;
  const said =
    others === 0
      ? names.join(" and ")
      : `${names.join(", ")} and ${String(others)} more`;
  const first = lines.find((l) => l.kind === "transcripts");
  return lines.flatMap((l) =>
    l === first
      ? [
          {
            ...newest,
            title: `Are these computers yours: ${said}?`,
            words:
              "Your agents were used on computers with these names. If you don't recognize one, its page says what to do. For each that's yours, choose whether transcripts from it come to githost.",
            several: true,
            href: COMPUTERS,
          },
        ]
      : l.kind === "transcripts"
        ? []
        : [l],
  );
}

/** The answer's groups as Home's lines, in its order; `viewer` is the reader's login. */
export function readyOf(answer: ReadyShape, viewer: string | null): Ready {
  const lines = answer.groups.flatMap((g) => {
    const { kind } = g;
    if (!isAsked(kind)) return [];
    return g.asks.flatMap((a): ReadyLine[] => {
      // Mentioned, and nobody waits for a word: news. One that couldn't be checked has no title, and is said as unread.
      if (kind === "mention" && !a.asks && a.subject.title !== "") return [];
      const page = localOf(a.subject.html_url);
      const by = (kind === "mention" ? a.mention?.author : null) ?? a.by;
      return [
        {
          kind,
          ...(kind === "ask" && a.thread_id !== null
            ? { thread: a.thread_id }
            : {}),
          act: ASKED[kind].act,
          words:
            kind === "transcripts"
              ? computerWords(a.by, isAnother(a.subject.title))
              : a.replied
                ? REPLIED
                : wordsOf(kind, a.by, viewer, kind === "mention" && a.asks),
          title:
            kind === "transcripts" ? titleOf(a.subject.title) : a.subject.title,
          ...(kind === "transcripts" ? { name: nameIn(a.subject.title) } : {}),
          who: by === viewer ? null : by,
          ...(a.agent_owner?.type === "Organization"
            ? { organizations: true }
            : {}),
          since: a.ready_since === null ? null : Date.parse(a.ready_since),
          quote:
            kind !== "mention" || a.mention === null
              ? null
              : withoutMention(a.mention.quote, viewer ?? ""),
          ...(kind === "mention" && a.asks
            ? wholeTo(a.mention?.whole, viewer ?? "")
            : {}),
          ...(kind === "mention" && a.also_asking.length > 0
            ? {
                also: a.also_asking.map((o) => ({
                  who: o.by,
                  since: o.asked_at === null ? null : Date.parse(o.asked_at),
                  quote:
                    o.quote === null
                      ? null
                      : withoutMention(o.quote, viewer ?? ""),
                  href: localOf(o.html_url),
                })),
              }
            : {}),
          step: a.step,
          repo: g.repository?.full_name ?? null,
          repoId: g.repository?.id ?? null,
          href:
            kind === "mention" && a.mention !== null
              ? localOf(a.mention.html_url)
              : page,
        },
      ];
    });
  });
  const asking = answer.groups.flatMap((g) =>
    g.asks.flatMap((a) => {
      const { title } = a.subject;
      return [
        ...(a.asks
          ? [
              {
                login: a.mention?.author ?? a.by,
                url: a.mention?.html_url ?? a.subject.html_url,
              },
            ]
          : []),
        ...a.also_asking.map((o) => ({ login: o.by, url: o.html_url })),
      ].flatMap(({ login, url }) =>
        login?.includes("/") === true
          ? [{ login, title, href: localOf(url) }]
          : [],
      );
    }),
  );
  const partial = lines.some((l) => l.title === "");
  const more = answer.more || answer.groups.some((g) => g.more);
  return {
    lines: together(
      folded(
        lines.filter((l) => l.title !== ""),
        more,
      ),
    ),
    more,
    mentioned: answer.mentioned ?? 0,
    news: (answer.news ?? []).map((n) => ({
      who: n.author,
      quote:
        n.quote === null || viewer === null
          ? n.quote
          : withoutMention(fromMention(n.quote, viewer), viewer),
      assigned: n.assigned,
      title: n.title,
      href: localOf(n.html_url),
      at: n.at === null ? null : Date.parse(n.at),
    })),
    partial,
    asking: asking.filter(
      (q, k) => asking.findIndex((x) => x.login === q.login) === k,
    ),
    whole: !more && !partial,
  };
}

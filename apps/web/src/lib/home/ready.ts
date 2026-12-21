// Home's Ready for you (githost#386): what someone asked of the person by name, as `GET /user/ready`
// answers it (@githost/rest/ready): their own Inbox's live asks, in repositories they read now, and in
// an archived one only what can still be answered. Three calls, whatever they lead. What's gone wrong (a
// failed build, an account's notice) is Home's own first part (./answer.ts), so it isn't asked for.
//
// An offer, never a pile (githost#157): a few, in the Inbox's order, and the rest one press away on
// Notifications, without saying how many or how long any has been there.

import { listReady, type ReadyShape } from "@githost/rest/ready";
import { localOf } from "../inbox/subject.ts";
import type { Services } from "../services/request";

/** The asks Home shows: the rest are on Notifications. */
export const READY_SHOWN = 6;

/** Each kind asked by name: what it says beside its title, and its one act. */
const ASKED = {
  review: { words: "asks for your review", act: "Review" },
  approval: { words: "a run to approve", act: "Approve" },
  key: { words: "asks for a key", act: "Give a key" },
  // A computer of theirs asks whether its agents' transcripts come to githost (githost#481): its words name
  // the computer (transcriptsWords).
  transcripts: { words: "", act: "Choose" },
  invitation: { words: "an invitation", act: "Accept" },
  assigned: { words: "assigned to you", act: "Open" },
  mention: { words: "mentions you", act: "Open" },
  ask: { words: "for you", act: "Open" },
} as const;
type Asked = keyof typeof ASKED;
const isAsked = (kind: string): kind is Asked => Object.hasOwn(ASKED, kind);

/** One thing asked of the person, as Home says it. */
export interface ReadyLine {
  readonly kind: Asked;
  readonly words: string;
  readonly act: string;
  readonly title: string;
  /** What was written there that mentions them, in its author's words, until they've read it (githost#157). */
  readonly quote: ReadyShape["groups"][number]["asks"][number]["mention"];
  /** The newest words there that @mention them, read or not: what was asked of them until it's answered (githost#681). */
  readonly said: ReadyShape["groups"][number]["asks"][number]["said"];
  /** `owner/name`, or null for an invitation to one they can't read yet. */
  readonly repo: string | null;
  readonly repoId: number | null;
  readonly href: string;
}

/** What's ready: Home's lines, and whether more waits than these. */
export interface Ready {
  readonly lines: readonly ReadyLine[];
  readonly more: boolean;
  /** An ask's repository couldn't be checked just now, so it has no title and isn't a line: Home says so. */
  readonly partial: boolean;
}

/** What's ready for the viewer: the Inbox, then the repositories its asks are in and who wrote to them (3), none for a stranger. */
/** What's ready for the viewer, the newest `limit` (Home shows READY_SHOWN; the Inbox gives at most 20). */
export async function readReady(
  s: Services,
  limit = READY_SHOWN,
): Promise<Ready> {
  if (s.viewerId === null) return { lines: [], more: false, partial: false };
  return s.withSeal(async (on) => {
    s.budget.spend("inbox ready");
    s.budget.spend("repo reads readable");
    s.budget.spend("directory names of who mentioned them");
    return readyOf(
      await listReady(await s.rest(on), {
        limit,
        kinds: Object.keys(ASKED),
      }),
    );
  });
}

/** auth's title for a computer's question: "Transcripts from <the computer's name>". */
const TRANSCRIPTS_FROM = "Transcripts from ";

/**
 * What a computer's question says under its title, naming the computer rather than leaving the reader a
 * pronoun to resolve: "Agents' transcripts stay on Ada's laptop until you choose whether they come to githost."
 */
export function transcriptsWords(title: string): string {
  const name = title.startsWith(TRANSCRIPTS_FROM)
    ? title.slice(TRANSCRIPTS_FROM.length)
    : "this computer";
  return `Agents' transcripts stay on ${name} until you choose whether they come to githost.`;
}

/** The answer's groups as Home's lines, in its order. */
export function readyOf(answer: ReadyShape): Ready {
  const lines = answer.groups.flatMap((g) => {
    const { kind } = g;
    if (!isAsked(kind)) return [];
    return g.asks.map((a): ReadyLine => {
      const page = localOf(a.subject.html_url);
      return {
        kind,
        ...ASKED[kind],
        ...(kind === "transcripts"
          ? { words: transcriptsWords(a.subject.title) }
          : {}),
        title: a.subject.title,
        quote: a.mention,
        said: a.said,
        repo: g.repository?.full_name ?? null,
        repoId: g.repository?.id ?? null,
        // A review is given on the pull request's changes.
        href:
          kind === "review" && /\/pull\/\d+$/.test(page)
            ? page + "/files"
            : page,
      };
    });
  });
  return {
    lines: lines.filter((l) => l.title !== ""),
    more: answer.more || answer.groups.some((g) => g.more),
    partial: lines.some((l) => l.title === ""),
  };
}

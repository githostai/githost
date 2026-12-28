// Everything the reader asked agents for themselves, however long ago (pages/agents/asked.astro, githost#1169): how the
// lists of several owners become one, where its next page begins, and what each row says, in Home's words. Pure.
import type * as Tenant from "@githost/repo/tenant";
import type { Stands } from "@githost/lib/standing";
import { askShown } from "./account/ask-words.ts";
import { shownPaths } from "./account/shows-done.ts";
import {
  ASIDE,
  CAME,
  cameOf,
  endedWithout,
  OVER,
  type CameOf,
} from "./came-of.ts";
import { gist } from "./feedrows.ts";
import {
  accountPath,
  currentZone,
  dayHeading,
  goalSetPath,
  plural,
  relativeWords,
} from "./format.ts";
import { type Asked, doneWords, farWords } from "./home/yours.ts";
import { statusWords } from "./status-html.ts";

type List = Tenant.AskedFor.OwnQuery["list"];
type Place = Tenant.AskedFor.Place;
type Own = Tenant.AskedFor.Own;

/** Where one owner's list goes on: from before `from`, or from its start where that owner hasn't answered yet. */
export interface GoesOn {
  readonly ownerId: number;
  readonly from: Place | undefined;
}

/** What one owner answered, and from where it was asked; null where it couldn't be read. */
export interface OwnerPage extends GoesOn {
  readonly page: Pick<Tenant.AskedFor.OwnPage, "jobs" | "next"> | null;
}

/**
 * Before everything an owner has, and still a place: it has answered once, so the starts that wait, which come with a
 * list read from its start, have been shown and don't come again.
 */
const TOP: Place = {
  id: Number.MAX_SAFE_INTEGER - 1,
  at: Number.MAX_SAFE_INTEGER,
};

/** By when it was asked, which its id begins with whoever's it is, or done; one done at a moment nobody knows comes last. */
const orderOf = (list: List, p: Place): number =>
  list === "open" ? p.id : (p.at ?? -1);

/**
 * The owners' pages as one, the latest first, at most `most` beside those put aside (Own's `aside`), and where each owner's list goes on after it: none for a
 * list that ends. Nothing is shown from before where some owner's reading stopped, since that owner may have more from
 * between. So a page may hold less than `most`, or nothing, and still have one after it. An owner that couldn't be read is
 * asked again from the same place by the next page, so what's its isn't lost from all of them: it comes late instead.
 */
export function asOne(
  list: List,
  owners: readonly OwnerPage[],
  most: number,
): { readonly jobs: readonly Own[]; readonly rest: readonly GoesOn[] } {
  const stops = owners
    .flatMap(({ ownerId, page }) =>
      page === null || page.next === null
        ? []
        : [{ ownerId, at: orderOf(list, page.next) }],
    )
    .toSorted((a, b) => b.at - a.at);
  const [stop] = stops;
  let counted = 0;
  const shown = owners
    .flatMap(({ ownerId, page }) =>
      (page?.jobs ?? []).map((job) => ({
        ownerId,
        job,
        at: orderOf(list, job.place),
      })),
    )
    .filter(
      (x) => stop === undefined || x.at > stop.at || x.ownerId === stop.ownerId,
    )
    .toSorted((a, b) => b.at - a.at)
    .filter(({ job }) => {
      if (counted === most) return false;
      if (job.aside !== true) counted++;
      return true;
    });
  return {
    jobs: shown.map((x) => x.job),
    rest: owners.flatMap(({ ownerId, from, page }): GoesOn[] => {
      if (page === null) return [{ ownerId, from }];
      const its = shown.filter((x) => x.ownerId === ownerId);
      if (its.length === page.jobs.length)
        return page.next === null ? [] : [{ ownerId, from: page.next }];
      return [{ ownerId, from: its.at(-1)?.job.place ?? from ?? TOP }];
    }),
  };
}

/** `rest` in an address: `7.900.1700,12.880.-,15`, each owner's id, then its place's id and moment. */
export const restText = (rest: readonly GoesOn[]): string =>
  rest
    .map(({ ownerId, from }) =>
      from === undefined
        ? String(ownerId)
        : `${String(ownerId)}.${String(from.id)}.${from.at === null ? "-" : String(from.at)}`,
    )
    .join(",");

/** What `restText` wrote; undefined for anything else, which reads as no place at all. */
export function restOf(text: string): readonly GoesOn[] | undefined {
  const rest = text.split(",").map((one): GoesOn | undefined => {
    const [, owner, id, at] =
      /^(\d{1,15})(?:\.(\d{1,16})\.(\d{1,16}|-))?$/.exec(one) ?? [];
    if (owner === undefined) return undefined;
    return {
      ownerId: Number(owner),
      from:
        id === undefined
          ? undefined
          : { id: Number(id), at: at === "-" ? null : Number(at) },
    };
  });
  const whole = rest.filter((r) => r !== undefined);
  return whole.length === rest.length ? whole : undefined;
}

/** An agent still on one of them. */
export interface StillOn {
  readonly stands: Stands<number>;
  /** It has yet to read what it was asked. */
  readonly unread: boolean;
  /** It says it's done, which waits for the reader whatever else it does meanwhile. */
  readonly saysDone: boolean;
  /** What it said last, about this or another job. */
  readonly said: { readonly text: string; readonly at: number } | null;
  /** What it asks the reader in a message, where it waits for that. */
  readonly question: string | null;
  /** It stopped for now while agents it started work. */
  readonly teamWorks: boolean;
}

/** Its agent is on it still, and its owner didn't say how it stands. */
const UNSAID: CameOf = { came: "going", says: "Not done yet" };

/** What came of one, as Home says it. */
function came(job: Own, on: StillOn | undefined, viewerId: number): CameOf {
  if (job.ended === "done") return CAME.done;
  const claimed =
    job.claim !== null && (job.called === null || job.claim.at > job.called.at);
  if (job.aside === true && job.byYou !== true) {
    if (job.ended === null) return OVER.revoked;
    if (job.ended === "taken-away") return OVER["taken-away"];
    return claimed ? OVER.claimed : OVER.retired;
  }
  if (job.ended !== null)
    return endedWithout(job.ended, claimed, job.byYou === true);
  if (on === undefined) return UNSAID;
  return on.saysDone
    ? CAME.check
    : (cameOf(on.stands, viewerId, job.setAt, on.unread, on.teamWorks) ??
        UNSAID);
}

/** What its agent asks, or said last while it had it. */
function wordsOf(
  job: Own,
  on: StillOn | undefined,
  is: CameOf,
): Pick<Asked, "words" | "whole"> {
  if (is === CAME.asks && on?.question != null)
    return { words: askShown(statusWords(on.question)), whole: null };
  // It hasn't read what it was asked, so what it says is about something else.
  if (is === CAME.unbegun) return { words: null, whole: null };
  // Its last words are kept with a job once it's over. Until then they're the agent's, and from before it was asked
  // they're about another job.
  const now = on?.said ?? null;
  const said =
    job.ended === null && now !== null && now.at >= job.setAt
      ? now.text
      : (job.said?.text ?? "");
  return is.came === "done" || is === CAME.check
    ? doneWords(said)
    : farWords(said);
}

/** One of them as a row; undefined where the directory has no name for its agent. */
export function askedRow(
  job: Own,
  login: string | undefined,
  on: StillOn | undefined,
  viewerId: number,
  origin: string,
): Asked | undefined {
  if (login === undefined) return undefined;
  const is = came(job, on, viewerId);
  return {
    title:
      job.issue === null || job.issue.title === ""
        ? gist(job.words)
        : job.issue.title,
    href: goalSetPath(login, job.setAt),
    agent: login,
    ...is,
    ...wordsOf(job, on, is),
    work:
      job.shown === null ? null : (shownPaths(job.shown, origin)?.work ?? null),
    askedAt: job.setAt,
  };
}

/** A start that waits for the reader's own computer: what they asked for is its agent's goal only once it begins. */
export const startRow = (start: {
  readonly login: string;
  readonly words: string;
  readonly at: number;
  /** What has to happen first, as every page says it. */
  readonly line: string;
}): Asked => ({
  title: gist(start.words),
  href: accountPath(start.login, "agent"),
  agent: start.login,
  ...CAME.startWaits,
  words: start.line,
  whole: null,
  work: null,
  askedAt: start.at,
});

/** One that's done, and when; null where nobody knows. */
export interface DoneRow {
  readonly row: Asked;
  readonly at: number | null;
}

/** Those done in one day; its heading null where the page can't tell the reader's days. */
export interface DoneOn {
  readonly day: string | null;
  readonly asked: readonly Asked[];
}

/** By the day each was done, in the order they come: the latest first, and those nobody knows the day of last. */
export function byDayDone(
  done: readonly DoneRow[],
  now = Date.now(),
): readonly DoneOn[] {
  const zoned = currentZone() !== undefined;
  return [
    ...Map.groupBy(done, ({ at }) =>
      !zoned
        ? null
        : at === null
          ? "Before githost kept the day"
          : dayHeading(at, now),
    ),
  ].map(([day, of]) => ({ day, asked: of.map((d) => d.row) }));
}

/** The fold with those put aside: the reader's own doing, or some that ended with nobody known to have ended them. */
export const asideWords = (aside: readonly Asked[]): string =>
  aside.every((a) =>
    Object.values<CameOf>(ASIDE).some((o) => o.says === a.says),
  )
    ? `You put aside ${plural(aside.length, "thing")}`
    : `${String(aside.length)} more ended without being done`;

/** How long ago the first of them was asked, where that's a day or more: age is what makes a request look forgotten. */
export function oldestOf(asked: readonly Asked[], now = Date.now()): string {
  const at = Math.min(...asked.map((a) => a.askedAt ?? now));
  return now - at < 86_400_000
    ? ""
    : `, the oldest asked ${relativeWords(at, now)}`;
}

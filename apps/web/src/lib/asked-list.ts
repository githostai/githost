// Everything the reader asked agents for themselves, however long ago (pages/agents/asked.astro, githost#1169): how the
// lists of several owners become one, where its next page begins, and what each row says, in Home's words. Pure.
import type * as Tenant from "@githost/repo/tenant";
import type { Stands } from "@githost/lib/standing";
import { shownPaths } from "./account/shows-done.ts";
import { CAME, cameOf, endedWithout, type CameOf } from "./came-of.ts";
import { gist } from "./feedrows.ts";
import { currentZone, dayHeading, goalSetPath } from "./format.ts";
import { type Asked, doneWords, farWords } from "./home/yours.ts";

type List = Tenant.AskedFor.OwnQuery["list"];
type Place = Tenant.AskedFor.Place;
type Own = Tenant.AskedFor.Own;

/** Where one owner's list goes on: from before `from`, or from its start where nothing of it has been shown. */
export interface GoesOn {
  readonly ownerId: number;
  readonly from: Place | undefined;
}

/** What one owner answered, and from where it was asked. */
export interface OwnerPage extends GoesOn {
  readonly page: Pick<Tenant.AskedFor.OwnPage, "jobs" | "next">;
}

/** By when it was asked, which its id begins with whoever's it is, or done; one done at a moment nobody knows comes last. */
const orderOf = (list: List, p: Place): number =>
  list === "open" ? p.id : (p.at ?? -1);

/**
 * The owners' pages as one, the latest first, at most `most`, and where each owner's list goes on after it: none for a
 * list that ends. Nothing is shown from before where some owner's reading stopped, since that owner may have more from
 * between. So a page may hold less than `most`, or nothing, and still have one after it.
 */
export function asOne(
  list: List,
  owners: readonly OwnerPage[],
  most: number,
): { readonly jobs: readonly Own[]; readonly rest: readonly GoesOn[] } {
  const stops = owners
    .flatMap(({ ownerId, page }) =>
      page.next === null ? [] : [{ ownerId, at: orderOf(list, page.next) }],
    )
    .toSorted((a, b) => b.at - a.at);
  const [stop] = stops;
  const shown = owners
    .flatMap(({ ownerId, page }) =>
      page.jobs.map((job) => ({ ownerId, job, at: orderOf(list, job.place) })),
    )
    .filter(
      (x) => stop === undefined || x.at > stop.at || x.ownerId === stop.ownerId,
    )
    .toSorted((a, b) => b.at - a.at)
    .slice(0, most);
  return {
    jobs: shown.map((x) => x.job),
    rest: owners.flatMap(({ ownerId, from, page }): GoesOn[] => {
      const its = shown.filter((x) => x.ownerId === ownerId);
      if (its.length === page.jobs.length)
        return page.next === null ? [] : [{ ownerId, from: page.next }];
      return [{ ownerId, from: its.at(-1)?.job.place ?? from }];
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
}

/** Its agent is on it still, and its owner didn't say how it stands. */
const UNSAID: CameOf = { came: "going", says: "Not done yet" };

/** What came of one, as Home says it. */
function came(job: Own, on: StillOn | undefined, viewerId: number): CameOf {
  if (job.ended === "done") return CAME.done;
  if (job.ended !== null)
    return endedWithout(
      job.ended,
      job.claim !== null &&
        (job.called === null || job.claim.at > job.called.at),
      job.byYou === true,
    );
  return on === undefined
    ? UNSAID
    : (cameOf(on.stands, viewerId, job.setAt, on.unread) ?? UNSAID);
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
  const said = job.said?.text ?? "";
  return {
    title:
      job.issue === null || job.issue.title === ""
        ? gist(job.words)
        : job.issue.title,
    href: goalSetPath(login, job.setAt),
    agent: login,
    ...is,
    ...(is.came === "done" || is === CAME.check
      ? doneWords(said)
      : farWords(said)),
    work:
      job.shown === null ? null : (shownPaths(job.shown, origin)?.work ?? null),
    askedAt: job.setAt,
  };
}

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

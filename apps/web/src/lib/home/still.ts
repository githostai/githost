// What stands still in the reader's own repositories (githost/githost#1197), and of their own agents' in an organization's where they may
// merge (githost/githost#1207): agents' changes that nobody has moved for an hour, and that wait for an agent that isn't at work, or for nobody. None of it waits for the reader by name, so it isn't
// among what does; but nobody else would tell them. From what Home has read already. Pure.
import { Listing } from "@githost/repo/tenant";
import { agentShown, pullPath } from "../format.ts";
import { refKey, type RefsNow } from "../status-refs.ts";
import { notTheirs } from "./led.ts";
import { samePull, type WaitingRow } from "./waiting.ts";

/** What stands still, as the reader's own account knows of it, or was told by an organization's (./theirs.ts). */
export interface ToldStill {
  readonly pulls: readonly (Listing.Still & {
    readonly elsewhere?: true | undefined;
  })[];
  readonly more: number;
}

/** One of them, as a row. */
export interface StillRow {
  readonly title: string;
  readonly href: string;
  readonly repo: string;
  /** Who opened it, by login. */
  readonly who: string;
  /** What it waits for, after its author's name. */
  readonly waits: string;
  readonly since: number;
}

/** What stands still: its rows, and how many more there are. */
export interface Still {
  readonly rows: readonly StillRow[];
  readonly more: number;
}

const listed = new Intl.ListFormat("en", { type: "conjunction" });

function waitsFor(
  p: Listing.Still,
  login: (id: number) => string,
  /** Its repository says now that it merges cleanly, which its account hears of in a moment. */
  mended: boolean,
): string {
  // One of the same owner's goes by its own name, as its author does beside it.
  const owner = login(p.accountId).split("/")[0];
  switch (p.waits) {
    case "review":
      return p.on.length === 0
        ? "asked nobody to look at it"
        : `waits for a review by ${listed.format(p.on.map((id) => agentShown(login(id), owner)))}`;
    case "author":
      return p.inConflict === true && !mended
        ? p.sentBack === true
          ? "was asked for changes, and another change has put this one in conflict"
          : "isn't at work, and another change has put this one in conflict"
        : p.sentBack === true
          ? "was asked for changes, and isn't at work"
          : "still has something to do on it, and isn't at work";
    case "merge":
      return "waits for somebody to merge it";
  }
}

/** Those the reader can open that are still open, and that no row of what waits for them has already. */
export function stillOf(
  { pulls, more }: ToldStill,
  from: {
    readonly names: ReadonlyMap<number, string>;
    readonly links: RefsNow;
    readonly login: (id: number) => string;
    readonly waiting: readonly WaitingRow[];
  },
): Still {
  const rows = pulls.flatMap((p): StillRow[] => {
    const repo = from.names.get(p.repoId);
    if (repo === undefined) return [];
    const now = from.links.get(refKey({ repo, number: p.number }));
    if (now === null || (now !== undefined && now.state !== "open")) return [];
    if (notTheirs(p, now)) return [];
    const href = pullPath(repo, p.number);
    const said = from.waiting.some((r) =>
      [
        r.on?.href,
        r.also?.href,
        ...(r.shows ?? []).map((s) => s.href ?? undefined),
      ].some((h) => h !== undefined && samePull(h, href)),
    );
    return said
      ? []
      : [
          {
            title: now?.title ?? p.title,
            href,
            repo,
            who: from.login(p.accountId),
            waits: waitsFor(
              p,
              from.login,
              now?.mergeState !== undefined && now.mergeState !== "dirty",
            ),
            since: p.since,
          },
        ];
  });
  // Counted only beside one that's shown: a number alone leads nowhere.
  return {
    rows: rows.slice(0, Listing.MAX_STILL),
    more:
      rows.length === 0
        ? 0
        : more + Math.max(0, rows.length - Listing.MAX_STILL),
  };
}

/** Home's first line of them; "" for none. */
export function stillWords({ rows, more }: Still): string {
  const n = rows.length + more;
  return n === 0
    ? ""
    : n === 1
      ? "1 change hasn't moved for an hour."
      : `${String(n)} changes haven't moved for an hour.`;
}

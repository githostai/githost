// An owner's audit log as a backup carries it (githost/githost#197): each entry as it was written, with
// the ids of the instance it was taken on, and beside each page the names those ids have there now, so
// another instance can tell which of its own accounts, repositories, teams and Projects they are.
// The names the log kept as they were then (audit_names) come in pages of their own.
import type * as AuditMoved from "@githost/lib/audit-moved";
import type * as Audit from "@githost/lib/audit";

/** One entry: its number in the log it was taken from, and the entry whole. */
interface SavedEntry {
  readonly seq: number;
  readonly entry: Audit.Entry;
}

/**
 * What the ids a page names are called where it was taken, now: an account's login (an agent's
 * `owner/name`), a repository's `owner/name`, a team's slug, a Project's `owner/number`. An id with no
 * name there now is left out, and comes back as nothing on the other instance.
 */
interface Named {
  readonly account: Readonly<Record<string, string>>;
  readonly repository: Readonly<Record<string, string>>;
  readonly team: Readonly<Record<string, string>>;
  readonly project: Readonly<Record<string, string>>;
}

/** A page of entries, oldest first. `next` is the last one's seq, null on the last page. */
interface EntriesPage {
  readonly entries: readonly SavedEntry[];
  readonly named: Named;
  readonly next: number | null;
}

/** A name the log kept, as audit_names has it, with its id where it was taken. */
interface SavedName {
  readonly kind: Audit.Named;
  readonly id: string;
  readonly since: number;
  readonly until: number | null;
  readonly name: string | null;
  readonly goneAt: number | null;
  readonly goneWhy: string | null;
}

/** A page of kept names, in the order they were kept. `next` is the cursor for the next page. */
interface NamesPage {
  readonly names: readonly SavedName[];
  readonly named: Named;
  readonly next: number | null;
}

/**
 * `POST /audit/backup`: a page of either, put back. `top` is the highest seq in the backup's log, so
 * every entry goes in below zero, before anything this instance writes.
 */
interface RestorePage {
  readonly top: number;
  readonly entries: readonly SavedEntry[];
  readonly names: readonly SavedName[];
  readonly named: Named;
}

/** What a restored page did. `left` counts the entries left out, each with an id too large to carry. */
interface Restored {
  readonly restored: number;
  readonly left: number;
  /**
   * The names the page gave, by kind, that nobody here has (#475): the operator's restore counts them
   * once however many pages give them.
   */
  readonly unfound: Readonly<Record<AuditMoved.Kind, readonly string[]>>;
}

/** The most a page carries: of entries, and of names. */
const MAX_PAGE = 100;

export type {
  EntriesPage,
  Named,
  NamesPage,
  Restored,
  RestorePage,
  SavedEntry,
  SavedName,
};
export { MAX_PAGE };

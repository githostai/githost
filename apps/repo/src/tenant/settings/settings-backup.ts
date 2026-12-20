// What an owner's home keeps that someone set, as a backup carries it (githost/githost#197): an
// organization's issue types, and the limits a site administrator set. Small and bounded, so it's one
// answer, on the account's line in accounts.jsonl.
import type * as IssueTypes from "../issue-types/issue-types.ts";

/** An organization's issue types, with their numbers, which its issues carry. */
interface SavedIssueTypes {
  /** The last number given to one, a deleted one's included: none is ever given twice. */
  readonly last: number;
  readonly types: readonly IssueTypes.Val[];
}

/** The limits set for the account here, each null while it's the default. */
interface SavedLimits {
  /** CI jobs at once. */
  readonly jobs: number | null;
  /** Agents' sessions at once. */
  readonly sessions: number | null;
  /** The most its cloud machines may cost a month, in micro-dollars. */
  readonly machineMicros: number | null;
}

/** `GET /settings/backup`, and what `POST /settings/backup` takes. */
interface SavedSettings {
  /** Null for a person, who has none. */
  readonly issueTypes: SavedIssueTypes | null;
  readonly limits: SavedLimits;
}

export type {
  SavedIssueTypes as IssueTypes,
  SavedLimits as Limits,
  SavedSettings as Settings,
};

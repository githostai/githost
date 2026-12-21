// What an owner's home keeps that someone set, as a backup carries it (githost/githost#197): an
// organization's issue types, and the limits set for it. Small and bounded, so it's one
// answer, on the account's line in accounts.jsonl.
import type * as IssueTypes from "../issue-types/issue-types.ts";
import type * as OrgCodespaces from "../org-codespaces/org-codespaces.ts";
import type * as Reach from "../reach/reach.ts";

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
  /** The most a site administrator lets its cloud machines cost a month, in micro-dollars. */
  readonly machineMicros: number | null;
  /** The most the account lets them itself. */
  readonly ownMachineMicros: number | null;
}

/** `GET /settings/backup`, and what `POST /settings/backup` takes. */
interface SavedSettings {
  /** Null for a person, who has none. */
  readonly issueTypes: SavedIssueTypes | null;
  readonly limits: SavedLimits;
  /** Who may use codespaces on an organization's private repositories; null for a person, who has no say. */
  readonly codespaces: OrgCodespaces.Kept | null;
}

/**
 * `GET /settings/backup`: what `POST /settings/backup` takes, and an organization's base role, which a
 * restore sets as it makes the organization (POST /api/admin/orgs) and not here.
 */
interface SettingsRead extends SavedSettings {
  /** The access every member has to the organization's repositories; null for none, and for a person. */
  readonly base: Reach.Role | null;
}

export type {
  SettingsRead as Read,
  SavedIssueTypes as IssueTypes,
  SavedLimits as Limits,
  SavedSettings as Settings,
};

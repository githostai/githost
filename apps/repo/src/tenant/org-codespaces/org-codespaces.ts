// The org-codespaces aspect's contract: who may use codespaces on an organization's private and
// internal repositories, by GitHub's names (its codespaces access).

const VISIBILITIES = [
  "disabled",
  "selected_members",
  "all_members",
  "all_members_and_outside_collaborators",
] as const;
type AccessVisibility = (typeof VISIBILITIES)[number];

/** What an organization nobody has chosen for has. */
const DEFAULT_VISIBILITY: AccessVisibility =
  "all_members_and_outside_collaborators";

/** Most people an organization chooses by name; past it, all of its members is the choice to make. */
const MAX_CHOSEN = 1_000;
/** Most people one call names (GitHub's). */
const MAX_NAMED = 100;

const isVisibility = (v: unknown): v is AccessVisibility =>
  VISIBILITIES.some((x) => x === v);

/** GET /codespaces/access: the setting, and a page of the people chosen, by account id. */
interface AccessPage {
  readonly visibility: AccessVisibility;
  /** Chosen, whether or not the setting counts them now. */
  readonly chosen: readonly number[];
  readonly total: number;
  /** For the next page, as `after`; null on the last. */
  readonly next: number | null;
}

/**
 * PUT /codespaces/access. `chosen` replaces who is chosen; absent, they stay as they are. `also` are chosen
 * besides, so a page that saw nobody chosen takes off nobody another owner has chosen since.
 */
interface AccessSet {
  readonly visibility: AccessVisibility;
  readonly chosen?: readonly number[] | undefined;
  readonly also?: readonly number[] | undefined;
}

/**
 * GET /codespaces/use: whether a person may use codespaces on a repository.
 *
 * `no-access`: they can't read it, so the caller answers as for a repository that doesn't exist.
 * `original`: it's a private fork of a repository they can't read any more.
 * `off`, `not-chosen`: the organization `by` decided so (the repository's, or its original's), and
 * `owner` says whether they own it, and so can change that.
 */
type UseAnswer =
  | {
      readonly may: true;
      /** Its files came from this person or an organization they're in, a fork's parent's too, and it isn't still an agent's own: its setup runs unasked (starts-from.ts). */
      readonly yours: boolean;
    }
  | { readonly may: false; readonly why: "no-access" | "original" }
  | {
      readonly may: false;
      readonly why: "off" | "not-chosen";
      readonly by: number;
      readonly owner: boolean;
    };

export type {
  AccessPage as Page,
  AccessSet as Set,
  AccessVisibility as Visibility,
  UseAnswer as Use,
};
export {
  DEFAULT_VISIBILITY,
  MAX_CHOSEN,
  MAX_NAMED,
  VISIBILITIES,
  isVisibility,
};

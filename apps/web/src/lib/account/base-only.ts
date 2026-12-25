// Who loses what when an organization's base role goes to nothing, and what its question says (githost#1063).

/** Who loses what in the org when what every member gets goes, by login. */
export interface BaseOnly {
  /** Those who have nothing else, and the first few. */
  readonly count: number;
  readonly logins: readonly string[];
  /** There are more members than were looked at. */
  readonly more: boolean;
  /** How many have something else; undefined where it isn't known (an organization still on the release before, githost#931). */
  readonly keep: number | undefined;
  /** Which of those lose which repositories; undefined where there are too many to say. */
  readonly losses:
    | {
        readonly repositories: number;
        readonly count: number;
        readonly people: readonly {
          readonly login: string;
          readonly count: number;
          readonly names: readonly string[];
        }[];
      }
    | undefined;
}

/**
 * Why nobody loses a repository when the base role goes, to follow "Nobody loses a repository:"; undefined where somebody
 * does, or where it isn't known. With none but public ones nobody does, whoever has only the base role.
 */
export function nobodyLoses(only: BaseOnly, org: string): string | undefined {
  if (only.losses === undefined) return undefined;
  if (only.losses.repositories === 0)
    return `${org} has none that aren't public`;
  if (only.count > 0 || only.losses.count > 0) return undefined;
  return only.keep === 0
    ? `${org} has no members besides its owners`
    : "each member has every one from a team, or was given it directly";
}

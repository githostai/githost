// What an agent still has, in words, once its goal is called done (still-holds.ts, githost#908).
import { plural } from "../format.ts";

/** What it still has, each counted. */
export interface Holds {
  readonly issues: number;
  readonly pulls: number;
  /** Repositories it has a role in; `more`: there are others. `every`: in all of its owner's. */
  readonly roles: {
    readonly count: number;
    readonly more: boolean;
    readonly every: boolean;
  };
  readonly keys: { readonly count: number; readonly more: boolean };
  readonly agents: number;
}

const some = (count: number, more: boolean, one: string, many: string) =>
  more ? `${String(count)} or more ${many}` : plural(count, one, many);

/** "3 open issues, a role in 2 repositories and 1 saved key"; "" for nothing. */
export function holdsWords(h: Holds): string {
  const roles = h.roles.every
    ? ["a role in all of its owner's repositories"]
    : h.roles.count > 0
      ? [
          `a role in ${some(h.roles.count, h.roles.more, "repository", "repositories")}`,
        ]
      : [];
  return new Intl.ListFormat("en-US").format([
    ...(h.issues > 0 ? [plural(h.issues, "open issue")] : []),
    ...(h.pulls > 0 ? [plural(h.pulls, "open pull request")] : []),
    ...roles,
    ...(h.keys.count > 0
      ? [some(h.keys.count, h.keys.more, "saved key", "saved keys")]
      : []),
    ...(h.agents > 0 ? [`${plural(h.agents, "agent")} under it`] : []),
  ]);
}

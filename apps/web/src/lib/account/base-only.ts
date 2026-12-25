// Who loses what when an organization's base role goes to nothing, and what its page says before and after (githost#1063).

/** Who loses what in the org when what every member gets goes, by login. */
export interface BaseOnly {
  /** Those who lose every repository that isn't public, and the first few. */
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
        readonly people: readonly Loser[];
        /** The agents who lose one with their person; undefined where there are too many roles to say. */
        readonly agents: Named | undefined;
      }
    | undefined;
}

/** How many, and the first of them by name. */
interface Named {
  readonly count: number;
  readonly names: readonly string[];
}

/** Somebody who loses some, and what they keep of those that aren't public. */
interface Loser extends Named {
  readonly login: string;
  readonly keeps: Named;
}

/** One kind of thing that happens: `lead` says what, then who, in `text` or a line `each`. */
export interface LossLine {
  readonly lead: string;
  readonly text: string;
  readonly each?: readonly string[];
}

const and = (xs: readonly string[]): string =>
  xs.length <= 1
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1) ?? ""}`;

const n = (count: number): string => count.toLocaleString("en-US");

/** "ada, bo and 3 more". */
const few = (of: Named): string =>
  and(
    of.count > of.names.length
      ? [...of.names, `${n(of.count - of.names.length)} more`]
      : of.names,
  );

/** Repositories by their names here: every one is this organization's. */
const here = (of: Named): Named => ({
  count: of.count,
  names: of.names.map((name) => name.slice(name.indexOf("/") + 1)),
});

const AGENTS =
  "an agent can do no more than the person it acts for, so theirs may stop too, in work that's under way.";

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

/**
 * What happens to whom when `org`'s base role goes from `was` to nothing, or, `done`, what happened: the same list, since
 * that's when an owner writes to them.
 */
export function lossLines(
  only: BaseOnly,
  org: string,
  was: "read" | "write" | "admin",
  done: boolean,
): readonly LossLine[] {
  const lines: LossLine[] = [];
  const { losses } = only;
  const unhurt = nobodyLoses(only, org);
  if (unhurt !== undefined)
    lines.push({
      lead: done ? "Nobody lost a repository:" : "Nobody loses a repository:",
      text: `${unhurt}.`,
    });
  else if (only.count > 0)
    lines.push({
      lead: `${done ? "Lost" : "Lose"} every repository that isn't public:`,
      text: `${few({ count: only.count, names: only.logins })}${only.more ? ", among the first 1,000 members" : ""}. This ${done ? "was" : "is"} all that ${done ? "let" : "lets"} ${only.count === 1 ? "them" : "each of them"} in.`,
    });
  if (losses !== undefined && losses.count > 0) {
    // Those who lose and keep the same, together: one line, however many they are.
    const alike = Map.groupBy(losses.people, (p) =>
      JSON.stringify([p.count, p.names, p.keeps]),
    );
    const each = [...alike.values()].flatMap((people) => {
      const [first] = people;
      if (first === undefined) return [];
      const one = people.length === 1;
      const verb = done
        ? one
          ? "lost"
          : "each lost"
        : one
          ? "loses"
          : "each lose";
      return [
        `${and(people.map((p) => p.login))} ${verb} ${n(first.count)}: ${few(here(first))}. ${one ? `${first.login} keeps` : "They keep"} ${few(here(first.keeps))}.`,
      ];
    });
    const rest = losses.count - losses.people.length;
    if (rest > 0)
      each.push(
        `${n(rest)} more ${rest === 1 ? "person" : "people"} ${done ? "lost" : rest === 1 ? "loses" : "lose"} some.`,
      );
    lines.push({
      lead: `${done ? "Lost" : "Lose"} some, and keep what a team or somebody gave them:`,
      text: "",
      each,
    });
  }
  if (losses === undefined && only.keep !== 0)
    lines.push({
      lead: `${done ? "Kept" : "Keep"} only what a team or somebody gave them:`,
      text: `${only.more || only.keep === undefined ? "every other member" : only.keep === 1 ? "1 member" : `${n(only.keep)} members`}. Wherever this ${done ? "was all that let them in, they lost" : "is all that lets them in, they lose"} the repository. Its Collaborators and teams page says how each person came by their access.`,
    });
  const agents = losses?.agents;
  if (agents === undefined) lines.push({ lead: "Agents:", text: AGENTS });
  else if (agents.count > 0)
    lines.push({
      lead: done
        ? "Agents that lost a repository with their person:"
        : "Agents that lose a repository with their person:",
      text: `${few(agents)}. An agent can do no more than the person it acts for, so work under way there may stop.`,
    });
  else if (unhurt === undefined)
    lines.push({
      lead: "Agents:",
      text: `none of theirs ${done ? "lost" : "loses"} a repository.${was === "read" ? "" : " Where a person can do less, theirs can too."}`,
    });
  return lines;
}

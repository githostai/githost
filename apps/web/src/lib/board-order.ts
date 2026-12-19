/**
 * The people an issue file names, as one account each, and a state as a title.
 */
/** An assignee as written ("@ada" is "ada"). */
const login = (a: string): string => a.replace(/^@/, "");
const same = (a: string, b: string): boolean =>
  login(a).toLowerCase() === login(b).toLowerCase();

/** A column's value as a title ("todo" → "Todo"); the files keep their values. */
export const titleOf = (v: string | null): string =>
  v === null ? "No state" : v.charAt(0).toUpperCase() + v.slice(1);

/**
 * One name for each account a board's assignees name. An issue file may name an agent bare
 * (`builder-7`) or by its login (`ines/builder-7`); when every login on the board with that name
 * has the same owner, they're one account, called by its name (`builder-7`), as old main's board
 * called it. Two owners' agents of the same name stay apart, each by its login. A person's login
 * has no "/", so it's its own name. Case aside and a leading "@" allowed, as everywhere here.
 *
 * `name` is what the board draws, groups and lists; `forms` is every way the board writes that
 * account, so `assignee:` matches whichever form the query uses.
 */
export interface AssigneeNames {
  name(a: string): string;
  forms(name: string): string[];
}
export function assigneeNames(written: readonly string[]): AssigneeNames {
  const short = (a: string) => login(a).slice(login(a).lastIndexOf("/") + 1);
  const byShort = new Map<string, string[]>();
  for (const a of written) {
    const k = short(a).toLowerCase();
    const seen = byShort.get(k) ?? [];
    if (!seen.some((s) => same(s, a))) seen.push(login(a));
    byShort.set(k, seen);
  }
  const names = new Map<string, string>();
  const forms = new Map<string, string[]>();
  for (const group of byShort.values()) {
    const owners = new Set(
      group
        .filter((a) => a.includes("/"))
        .map((a) => a.slice(0, a.lastIndexOf("/")).toLowerCase()),
    );
    if (owners.size <= 1) {
      // One account: called by its name as the board writes it bare, else as its login ends.
      const name = group.find((a) => !a.includes("/")) ?? short(group[0]!);
      for (const a of group) names.set(a.toLowerCase(), name);
      forms.set(name.toLowerCase(), [...new Set([name, ...group])]);
    } else
      for (const a of group) {
        names.set(a.toLowerCase(), a);
        forms.set(a.toLowerCase(), [a]);
      }
  }
  return {
    name: (a) => names.get(login(a).toLowerCase()) ?? login(a),
    forms: (n) => forms.get(login(n).toLowerCase()) ?? [login(n)],
  };
}

/** An account a written name is: its whole login, which with its kind is what its mark is drawn from. */
export interface Account {
  login: string;
  kind: "user" | "agent";
  /** An agent whose credentials are revoked: assigned, it can do nothing until it's restored. */
  revoked?: true;
}
export type Named = (name: string) => Account | undefined;

/** The account `name` (as `names` calls it) is: the login the page itself writes for it, else `named`'s. */
export function accountOf(
  name: string,
  names: AssigneeNames,
  named: Named,
): Account | undefined {
  const written = names.forms(name).find((f) => f.includes("/"));
  return written !== undefined
    ? (named(written) ?? { login: written, kind: "agent" })
    : named(name);
}

/** What an assignee's mark is drawn from: its account, or its bare name, known to be nobody's. */
export const markOf = (
  name: string,
  account: Account | undefined,
): { name: string; kind: "user" | "agent" | "unknown" } => ({
  name: account?.login ?? name,
  kind: account?.kind ?? "unknown",
});

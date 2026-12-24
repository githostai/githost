// What a name typed in a repository's form can mean (typed-names.ts reads what this needs).

/** Whom a name is: their id, and their login in full. */
export interface Typed {
  readonly id: number;
  readonly login: string;
}

const agentAt = (name: string, full: string): string | undefined => {
  const owner = full.split("/")[0] ?? "";
  return name.includes("/") || owner === "" ? undefined : `${owner}/${name}`;
};

/** `typed` with each bare name's agent beside it, to ask the directory for both at once. */
export function namesToAsk(typed: readonly string[], full: string): string[] {
  return typed.flatMap((name) => {
    const agent = agentAt(name, full);
    return agent === undefined ? [name] : [name, agent];
  });
}

/** The names that somebody has as their login, and an agent of the owner's goes by too. */
export const twoCalled = (
  typed: readonly string[],
  full: string,
  ids: ReadonlyMap<string, number>,
): string[] =>
  typed.filter((name) => {
    const agent = agentAt(name, full);
    return (
      agent !== undefined &&
      ids.has(name.toLowerCase()) &&
      ids.has(agent.toLowerCase())
    );
  });

/**
 * Whom each name is, by lower-cased name. Where a person and an agent are both called it, it's the person only if they're
 * in `works`, those with a role in the repository: in a public one they may be a stranger, who'd be told of work that
 * isn't theirs while its reader thinks the agent was.
 */
export function settle(
  typed: readonly string[],
  full: string,
  ids: ReadonlyMap<string, number>,
  works: ReadonlySet<string>,
): Map<string, Typed> {
  const here = new Set([...works].map((l) => l.toLowerCase()));
  const two = new Set(twoCalled(typed, full, ids));
  const whom = new Map<string, Typed>();
  for (const name of typed) {
    const agent = agentAt(name, full);
    const logins =
      agent === undefined
        ? [name]
        : two.has(name) && !here.has(name.toLowerCase())
          ? [agent]
          : [name, agent];
    for (const login of logins) {
      const id = ids.get(login.toLowerCase());
      if (id === undefined) continue;
      whom.set(name.toLowerCase(), { id, login });
      break;
    }
  }
  return whom;
}

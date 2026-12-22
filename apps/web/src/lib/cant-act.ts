// Whose move it is, when the agent whose move it would be can't act (githost#842): a pull request that waits on a
// retired agent waits on nobody, so it says that somebody else has to go on with it. Pure, and only what the agent's own
// page shows everybody: that it's retired, revoked or stopped. Never why, nor "for good": a revoked agent can be restored.
import type { AgentWaits } from "@githost/lib/causes";

/** An agent that can't act now, among those something waits on. */
export interface CantAct {
  readonly login: string;
  readonly why: AgentWaits["why"];
}

/** Nobody expects it back: retired or revoked. A stopped one goes on once it's started again. */
export const isGone = (why: AgentWaits["why"] | undefined): boolean =>
  why === "retired" || why === "revoked";

/**
 * Whose move it is when it's `shown`'s and it can't act, with what there is to do ("finish this"). Undefined
 * where it can: the page's own words say it. `takers`: whom it's assigned to instead, by the names the sentence uses ("you" for its reader).
 */
export function cantDo(
  shown: string,
  why: AgentWaits["why"] | undefined,
  todo: string,
  takers: readonly string[] = [],
): string | undefined {
  if (why === undefined) return undefined;
  const [one, ...more] = takers;
  const who =
    one === undefined
      ? "somebody else has"
      : more.length === 0
        ? `${one} ${one === "you" ? "have" : "has"}`
        : `${takers.slice(0, -1).join(", ")} and ${String(takers.at(-1))} have`;
  return isGone(why)
    ? `${shown} was ${why}, so ${who} to ${todo}`
    : `${shown} is stopped. Started again, ${shown} can ${todo}`;
}

/** Whom a review or a merge waits on, split by whether they can give it. */
export interface Able {
  /** Those who can, or could once started again where nobody else is asked. */
  readonly logins: readonly string[];
  /** Nobody asked can: what to say in place of their names. */
  readonly nobody: string | undefined;
}

/**
 * Whom a review waits on, without the agents that are gone: named, they'd be waited for. Where every one asked is, it
 * says so.
 */
export function ableTo(
  logins: readonly string[],
  cant: readonly CantAct[],
  nameOf: (login: string) => string,
  todo: string,
): Able {
  const why = new Map(cant.map((c) => [c.login, c.why]));
  const here = logins.filter((l) => !isGone(why.get(l)));
  const [first] = logins;
  if (first === undefined) return { logins, nobody: undefined };
  if (here.length === 0)
    return {
      logins: [],
      nobody:
        logins.length === 1
          ? cantDo(nameOf(first), why.get(first), todo)
          : `None of the ${String(logins.length)} agents asked can ${todo} now, so somebody else has to`,
    };
  const [only] = here;
  if (here.length === 1 && only !== undefined && why.get(only) === "stopped")
    return { logins: here, nobody: cantDo(nameOf(only), "stopped", todo) };
  return { logins: here, nobody: undefined };
}

// What signing out everywhere does to a person's codespaces (githost/program#474), in words: before they press it,
// and on Your codespaces after. Every one stops, a sleeping one too, and none starts until its person starts it.
import { plural } from "./format.ts";

/** What signing out everywhere would stop. */
export interface WouldStop {
  readonly codespaces: number;
  /** More than were counted: the number is said with a "+". */
  readonly more: boolean;
  /** Agents with a place in one of them, at work or asleep; null: more codespaces than were read, so not counted. */
  readonly agents: number | null;
}

/** What happens to their codespaces, for the question before the press; undefined with none. */
export function stopsWords(of: WouldStop): string | undefined {
  const { codespaces, more, agents } = of;
  if (codespaces === 0) return undefined;
  const one = codespaces === 1 && !more;
  const them = one ? "it" : "them";
  const there =
    agents === null
      ? `, and agents there can't work until you start ${them} again`
      : agents === 0
        ? ""
        : `, and the ${agents === 1 ? "agent" : `${String(agents)} agents`} there can't work until you start ${them} again`;
  return `Your ${one ? "codespace stops" : `${String(codespaces)}${more ? "+" : ""} codespaces stop`}${there}. ${one ? "Its" : "Their"} files stay. Once you sign in again, one press on Your codespaces puts ${them} back as ${one ? "it was" : "they were"}.`;
}

/** What putting them back did: `asked` of them, `done` of those there. `name`: the one's, where one was asked. */
export function backWords(asked: number, done: number, name: string): string {
  if (asked === 1) return `${name} is back as it was.`;
  return done === asked
    ? `${plural(done, "codespace")} are back as they were.`
    : `${String(done)} of ${String(asked)} codespaces ${done === 1 ? "is back as it was" : "are back as they were"}. The rest couldn't be.`;
}

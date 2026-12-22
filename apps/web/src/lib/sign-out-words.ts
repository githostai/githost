// What signing out everywhere does to a person's codespaces (githost/program#474), in words: before they press it,
// and on Your codespaces after. Every one stops, a sleeping one too, and none starts until its person starts it.
import { plural } from "./format.ts";

/** What signing out everywhere would stop. */
export interface WouldStop {
  readonly codespaces: number;
  /** More than were counted: the number is said with a "+". */
  readonly more: boolean;
  /** Agents with a live session in one of them; null: more codespaces than were read, so not counted. */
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

/**
 * What a press that puts them back found: how many are, how many were still stopping, so they aren't yet, and how
 * many of those that are were up and stay asleep, since a limit for the month keeps them from starting.
 */
export interface PutBack {
  readonly done: number;
  readonly stopping: number;
  readonly asleep: number;
}

/**
 * What putting `asked` of them back did. One is named, and said to be starting where it was up (`up`): it comes up
 * once its last machine has ended, so it isn't running yet.
 */
export function backWords(
  asked: number,
  did: PutBack,
  one: { readonly name: string; readonly up: boolean },
): { readonly ok: boolean; readonly said: string } {
  const { done, stopping, asleep } = did;
  if (asked === 1) {
    if (stopping > 0)
      return {
        ok: false,
        said: `${one.name} is still stopping. Try again in a moment.`,
      };
    if (done === 0)
      return { ok: false, said: "That codespace is gone already." };
    return {
      ok: true,
      said:
        asleep > 0
          ? `${one.name} is back, asleep. It can start once this month's limit lifts.`
          : one.up
            ? `${one.name} is starting again.`
            : `${one.name} is back, asleep as it was.`,
    };
  }
  const said =
    done === asked
      ? `${plural(done, "codespace")} are back${asleep > 0 ? ", asleep. They can start once this month's limit lifts." : ". Those that were running are starting again."}`
      : `${String(done)} of ${String(asked)} codespaces ${done === 1 ? "is" : "are"} back.`;
  return {
    ok: done > 0,
    said:
      stopping > 0
        ? `${said} ${String(stopping)} ${stopping === 1 ? "is" : "are"} still stopping: try again in a moment.`
        : said,
  };
}

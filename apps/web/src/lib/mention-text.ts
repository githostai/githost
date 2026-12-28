// The name being typed after an @ in a draft, and the draft with a whole one in its place (lib/mention-box.ts).
import { FEWEST, MOST, type Suggestion } from "./people-box/login-text.ts";
import { proseOf } from "./reach.ts";

/** A name that has been begun: its @, where it ends, and what's typed of it before the caret. */
export interface Begun {
  readonly from: number;
  readonly to: number;
  readonly typed: string;
}

/** The mention the caret is in; undefined where there's none, as in code, a quote or an email address. */
export function begun(draft: string, caret: number): Begun | undefined {
  const m =
    /(?:^|[^\w@/.`-])@((?:[a-z0-9][a-z0-9-]*(?:\/[a-z0-9._-]*)?)?)$/i.exec(
      draft.slice(0, caret),
    );
  const typed = m?.[1];
  if (typed === undefined) return undefined;
  const from = caret - typed.length - 1;
  if (proseOf(draft)[from] !== "@") return undefined;
  const rest = /^[\w./-]*/.exec(draft.slice(caret))?.[0] ?? "";
  // A name's own end, not the full stop after it.
  return { from, to: caret + rest.replace(/[./-]+$/, "").length, typed };
}

/** `login` in place of `at`: the words to put there, a space after them unless one follows, and where the caret goes. */
export function named(
  draft: string,
  at: Begun,
  login: string,
): { readonly words: string; readonly caret: number } {
  const next = draft[at.to];
  const words = `@${login}${next === undefined || /\w/.test(next) ? " " : ""}`;
  // Past the space, so the name is finished, and what's typed next isn't part of it.
  const after =
    words.endsWith(" ") || next === " " ? login.length + 2 : login.length + 1;
  return { words, caret: at.from + after };
}

/** Whom an answer held, and what was typed when it was asked for. */
export interface Answered {
  readonly typed: string;
  readonly people: readonly Suggestion[];
}

/**
 * Those of an answer that `typed` finds, by the read's own rule: the start of a login, or any part of an agent's own name.
 * Undefined where it has to be asked again: the answer was full, or was for something else, or what's typed may be a word of
 * what an agent was asked for, which only the read can tell. After an owner's slash it's a name.
 */
export function narrowed(
  { typed: was, people }: Answered,
  typed: string,
): readonly Suggestion[] | undefined {
  const q = typed.toLowerCase();
  if (
    !q.includes("/") ||
    people.length >= MOST ||
    !q.startsWith(was.toLowerCase())
  )
    return undefined;
  return people.filter(({ login, agent }) => {
    const l = login.toLowerCase();
    return (
      l.startsWith(q) || (agent && l.slice(l.indexOf("/") + 1).includes(q))
    );
  });
}

/**
 * What the list says under those it offers for `typed`: that there are more, or that nobody was found, once enough is typed
 * to look for a word of what an agent was asked for. `offers`: this reader is offered somebody here for a plain @. A passer-by
 * isn't, so nobody found means nothing to them.
 */
export const noteFor = (
  typed: string,
  found: number,
  more: boolean,
  offers: boolean,
): string | undefined =>
  found > 0
    ? more
      ? "Type to find more"
      : undefined
    : offers && typed.length >= FEWEST
      ? `Nobody found here for “${typed}”. Try another word.`
      : undefined;

/** Whom a comment in `repo` may be for, where `typed` begins the name; `near` come first. */
export const whomPath = (
  repo: string,
  typed: string,
  near: readonly string[],
): string =>
  `/-/read/agents?${new URLSearchParams({ repo, people: "1", text: typed, ...(near.length === 0 ? {} : { near: near.join(",") }) })}`;

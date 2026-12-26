// The name being typed after an @ in a draft, and the draft with a whole one in its place (lib/mention-box.ts).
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

/** Whom a comment in `repo` may be for, where `typed` begins the name; `near` come first. */
export const whomPath = (
  repo: string,
  typed: string,
  near: readonly string[],
): string =>
  `/-/read/agents?${new URLSearchParams({ repo, people: "1", text: typed, ...(near.length === 0 ? {} : { near: near.join(",") }) })}`;

// How a person or an agent is drawn in a list of suggestions (styles/components/suggest.css): their picture, their login
// and what's said of them. For the login box and a comment's @.
import type * as Pictures from "../critters";
import type { Suggestion } from "./login-text";

export const words = (cls: string, text: string): HTMLElement => {
  const span = document.createElement("span");
  span.className = cls;
  span.textContent = text;
  return span;
};

let critters: typeof Pictures | undefined;

/** The pictures' code, fetched once somebody is about to be shown. */
export const pictures = async (): Promise<void> => {
  critters ??= await import("../critters").catch(() => undefined);
};

/** Their picture, as IdentityMark.astro draws it: made here from the login. */
export function mark(login: string, agent: boolean): Node[] {
  if (critters === undefined) return [];
  const c = critters.critter(login, !agent, 20, critters.critterId());
  const span = words(`mark critter ${agent ? "square" : "round"}`, "");
  span.style.setProperty("--size", "20px");
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = c.day + c.night;
  span.append(words("critter-l", login.slice(0, 1)));
  return [span];
}

/** A login and what's said of it, which goes under the login where the box is too narrow for both. */
export function loginRow(login: string, note: string | undefined): HTMLElement {
  const row = words("suggest-w", "");
  row.append(
    words("suggest-l", login),
    ...(note === undefined ? [] : [words("suggest-n", note)]),
  );
  return row;
}

/** An agent offered for a repository: its name, what it was asked for, or else what it last said it's doing, and why it couldn't start now. */
export function agentRow(s: Suggestion, notes: readonly string[]): HTMLElement {
  const row = words("suggest-a", "");
  const name = words("suggest-l", s.login);
  for (const word of notes) name.append(words("suggest-h", word));
  row.append(
    name,
    ...(s.asked !== undefined
      ? [
          words(
            "suggest-d suggest-asked",
            `${s.asked.yours ? "You asked" : "Asked for"}: ${s.asked.words}`,
          ),
        ]
      : s.doing === undefined
        ? []
        : [words("suggest-d", `Last said: ${s.doing}`)]),
  );
  return row;
}

/** `path`'s answer, or undefined for a refusal, a failure or one no longer wanted. */
export async function read<T>(
  path: string,
  signal: AbortSignal,
): Promise<T | undefined> {
  try {
    const res = await fetch(path, {
      signal,
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

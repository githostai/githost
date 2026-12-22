// The app an agent has running on its machine, said on its page with the way to it (program#474): somebody who comes
// back to see what it built would otherwise have to open its machine to learn there's anything to see.
import type * as SessionApps from "@githost/auth/session-apps";

export interface AppLine {
  readonly line: string;
  /** Whether its machine's page opens it, or offers to start it again. */
  readonly opens: boolean;
}

/** "node vite 5173", as its tab on the machine's page is named. */
const named = (a: SessionApps.App): string =>
  a.program === null ? `port ${a.port}` : `${a.program} ${a.port}`;

/**
 * Null where nothing is said of its open session (`session`), or nothing can be done about it. `computer`: it runs on
 * a person's own, by name, whose browser opens it and githost can't. `opens`: the reader may open its machine's page.
 */
export function appLine(
  held: SessionApps.Held | null,
  session: string | undefined,
  at: { readonly computer: string | null; readonly opens: boolean },
): AppLine | null {
  const [first] = held?.apps ?? [];
  if (held === null || first === undefined || held.session !== session)
    return null;
  const n = held.apps.length;
  if (!held.running)
    return at.opens
      ? {
          line: n === 1 ? "Its app is stopped." : "Its apps are stopped.",
          opens: true,
        }
      : null;
  if (at.computer !== null)
    return {
      line:
        n === 1
          ? `It has an app running on ${at.computer}. In a browser there, open localhost:${first.port}.`
          : `It has ${n} apps running on ${at.computer}. In a browser there, open ${held.apps.map((a) => `localhost:${a.port}`).join(" or ")}.`,
      opens: false,
    };
  return at.opens
    ? {
        line:
          n === 1
            ? `It has an app running: ${named(first)}.`
            : `It has ${n} apps running: ${held.apps.map(named).join(", ")}.`,
        opens: true,
      }
    : null;
}

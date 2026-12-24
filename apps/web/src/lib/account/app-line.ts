// The app an agent has running on its machine, said on its page with the way to it (program#474): somebody who comes
// back to see what it built would otherwise have to open its machine to learn there's anything to see.
import type * as SessionApps from "@githost/auth/session-apps";

export interface AppLine {
  readonly line: string;
  /** The link's words: to its machine's page, which opens the app, or to `ask` in the box. Null: githost can't open it. */
  readonly act:
    | "See it"
    | "See them"
    | "Start it again"
    | "Start them again"
    | null;
  /** What asks the agent for it again, for the message box on its page: only its agent can start it. */
  readonly ask: string | null;
}

const and = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1) ?? ""}`;

/**
 * Null where nothing is said of its open session (`session`), or nothing can be done about it. `computer`: it runs on
 * a person's own, by name, whose browser opens it and githost can't. `opens`: the reader may open its machine's page.
 * An app is told by its port: what the machine knows it by is the command that runs it, which few would know.
 */
export function appLine(
  held: SessionApps.Held | null,
  session: string | undefined,
  at: { readonly computer: string | null; readonly opens: boolean },
): AppLine | null {
  if (held === null || held.apps.length === 0 || held.session !== session)
    return null;
  const one = held.apps.length === 1;
  const ports = held.apps.map((a) => String(a.port));
  if (held.running && at.computer !== null)
    return {
      line: `It has ${one ? "an app" : `${ports.length} apps`} running on ${at.computer}. In a browser there, open ${and(ports.map((p) => `localhost:${p}`))}.`,
      act: null,
      ask: null,
    };
  if (!at.opens) return null;
  return held.running
    ? {
        line: one
          ? `It has an app running on port ${and(ports)}.`
          : `It has ${ports.length} apps running, on ports ${and(ports)}.`,
        act: one ? "See it" : "See them",
        ask: null,
      }
    : {
        line: `Its ${one ? "app" : "apps"} stopped after it had rested for a while.`,
        act: one ? "Start it again" : "Start them again",
        ask: `Please start your ${one ? "app on port" : "apps on ports"} ${and(held.apps.map((a) => (a.program === null ? String(a.port) : `${String(a.port)} (${a.program})`)))} again. ${one ? "It" : "They"} stopped when you went to sleep.`,
      };
}

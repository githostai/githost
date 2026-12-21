// How a codespace of a person's own stands, on every page that shows one: the list, a repository's Code
// button, the page of terminals and the space itself. A codespace is a computer of theirs that can have no
// agents, one or several, and is signed in to Claude or isn't. The words and colors are StateLabel's
// (components/states.ts, kind "codespace"). Nothing here touches the server, so an island can use it too.
import type { MachineState } from "@githost/lib/machine-state";

/** What a codespace's standing depends on. */
export interface CodespaceFacts {
  readonly state: MachineState;
  /** Whether Claude Code there says it's signed in; null while it hasn't said. */
  readonly signedIn: boolean | null;
  /** How many agents have a place there now. */
  readonly agents: number;
}

export type CodespaceStanding =
  | "queued"
  | "starting"
  | "sign_in"
  | "standing_by"
  | "running"
  | "stopping"
  | "asleep"
  | "failed";

/** An awake one says what it waits for before what it could do. `sign_in` goes first where several are signed in to. */
export function codespaceStanding(c: CodespaceFacts): CodespaceStanding {
  switch (c.state) {
    case "Queued":
      return "queued";
    case "Starting":
      return "starting";
    case "ShuttingDown":
      return "stopping";
    case "Shutdown":
      return "asleep";
    case "Failed":
      return "failed";
    case "Available":
      if (c.signedIn === false) return "sign_in";
      return c.signedIn === true && c.agents === 0 ? "standing_by" : "running";
  }
}

/** Which of Start and Stop a codespace offers now; undefined while it's between the two. */
export function codespaceOffers(
  state: MachineState,
): "start" | "stop" | undefined {
  if (state === "Shutdown" || state === "Failed") return "start";
  return state === "Available" || state === "Queued" ? "stop" : undefined;
}

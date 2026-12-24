// The mark and color each state of an agent has, wherever one is drawn (githost#981): the agent's own page, and a
// codespace's row, whose island takes it from here with nothing of a server's.
import { ranOut, type Standing, type Stands } from "@githost/lib/standing";

/** The mark and color a state has, as a StateLabel's session state (components/states.ts). One left out doesn't compile. */
const MARKS: Readonly<Record<Standing, string>> = {
  working: "running",
  starting: "starting",
  asking: "waiting",
  "says-done": "waiting",
  "goal-not-done": "idle",
  waiting: "waiting",
  "goes-on": "waiting",
  stuck: "failed",
  unheard: "unheard",
  resting: "done",
  ended: "none",
  "didnt-start": "none",
  "not-started": "none",
  stopped: "none",
  revoked: "none",
  retired: "none",
  unavailable: "unavailable",
};

/** `s` as a StateLabel's session state. `yours`: whom it waits for is who reads it. */
export const standsMark = (
  s: Pick<Stands, "is" | "cause">,
  yours: boolean,
): string =>
  yours && (s.is === "asking" || s.is === "says-done" || s.is === "waiting")
    ? "asking"
    : s.is === "stuck" && ranOut(s.cause)
      ? "exhausted"
      : MARKS[s.is];

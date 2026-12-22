// What a codespace's person reads of the agents their Stop holds (program#474, 1558), cut off by it or not yet
// started: who waits, and what Start adds. Once for the list of codespaces and the page of terminals.

/** The agents held in a codespace since its person stopped it: how many, and the first few's logins. */
export interface HeldAgents {
  readonly count: number;
  readonly names: readonly string[];
}

/** Nobody. */
export const NOBODY_HELD: HeldAgents = { count: 0, names: [] };

/** An agent as its person knows it: "ada/scout" is scout. */
const nameOf = (login: string): string => login.split("/").at(-1) ?? login;

/** One by its name, several by their number. */
const who = (held: HeldAgents): string => {
  const [only] = held.names;
  if (held.count === 1) return only === undefined ? "1 agent" : nameOf(only);
  return `${String(held.count)} agents`;
};

/**
 * "scout waits, since you stopped this codespace"; `where` names it where the page isn't about one. It doesn't say
 * what they were doing: one held may never have started. Undefined where nobody is held.
 */
export const heldLine = (
  held: HeldAgents,
  where = "this codespace",
): string | undefined =>
  held.count === 0
    ? undefined
    : `${who(held)} ${held.count === 1 ? "waits" : "wait"}, since you stopped ${where}`;

/**
 * A press that lets them go on says so, since nothing else does: "Start, and scout goes on". Just `press` where
 * nobody is held.
 */
const goesOn = (press: string, held: HeldAgents): string =>
  held.count === 0 ? press : `${press}, and ${goOn(held)}`;

/** "scout goes on", "2 agents go on": what a press that names them did, for the line that answers it. */
export const goOn = (held: HeldAgents): string =>
  `${who(held)} ${held.count === 1 ? "goes" : "go"} on`;

/** Who a press's own line says goes on, read back out of it for the row it was about: "scout goes on". */
export const whoWentOn = (line: string): string =>
  /(?:^|, and )([^,]+ (?:goes|go) on)(?: in |\.$)/.exec(line)?.[1] ??
  "The agents you stopped here go on";

export const startWords = (held: HeldAgents): string => goesOn("Start", held);

/** Where it's up already, and only they wait: "Let scout go on". */
export const letGoWords = (held: HeldAgents): string =>
  `Let ${who(held)} go on`;

/**
 * Asleep, and agents were stopped there too: letting them go on starts it, which costs, so the press says that first
 * and the line that answers it says agents may work there again.
 */
export const startLetWords = (held: HeldAgents): string =>
  `Start, and let ${who(held)} go on`;

export const letAgentsWords = (held: HeldAgents): string =>
  goesOn("Let agents work here", held);

// What a codespace's person reads of the agents their Stop cut off (program#474, 1558): who was in the middle of
// something, and what Start adds. Once for the list of codespaces and the page of terminals.

/** The agents held in a codespace since its person stopped it: how many, and the first few's logins. */
export interface HeldAgents {
  readonly count: number;
  readonly names: readonly string[];
}

/** An agent as its person knows it: "ada/scout" is scout. */
const nameOf = (login: string): string => login.split("/").at(-1) ?? login;

/** One by its name, several by their number. */
const who = (held: HeldAgents): string => {
  const [only] = held.names;
  if (held.count === 1) return only === undefined ? "1 agent" : nameOf(only);
  return `${String(held.count)} agents`;
};

/** "scout was in the middle of something"; undefined where nobody is held. */
export const heldLine = (held: HeldAgents): string | undefined =>
  held.count === 0
    ? undefined
    : `${who(held)} ${held.count === 1 ? "was" : "were"} in the middle of something`;

/** What Start's button says: "Start, and scout goes on". */
export const startWords = (held: HeldAgents): string =>
  held.count === 0
    ? "Start"
    : `Start, and ${who(held)} ${held.count === 1 ? "goes" : "go"} on`;

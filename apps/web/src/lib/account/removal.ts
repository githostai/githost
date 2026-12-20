// What removing a computer says of the agents on it, before anyone presses (RunnerView's Remove).

/** Names in a sentence: the first few, then how many more. */
export function names(all: readonly string[]): string {
  const shown =
    all.length > 4
      ? [...all.slice(0, 3), `${String(all.length - 3)} more`]
      : all;
  return new Intl.ListFormat("en", { type: "conjunction" }).format(shown);
}

/**
 * Who has a session on it, asleep ones included, since theirs end too: by name, and led by how many
 * when they're too many to name. `sessions` counts them all, an agent whose name isn't known too.
 * Null when nothing is on it.
 */
export function onIt(
  sessions: number,
  agents: readonly string[],
): string | null {
  if (sessions === 0) return null;
  if (agents.length < sessions)
    return sessions === 1
      ? "An agent has a session on this computer."
      : `${String(sessions)} agents have sessions on this computer.`;
  if (agents.length > 4)
    return `${String(agents.length)} agents have sessions on this computer: ${names(agents)}.`;
  return agents.length === 1
    ? `${names(agents)} has a session on this computer.`
    : `${names(agents)} have sessions on this computer.`;
}

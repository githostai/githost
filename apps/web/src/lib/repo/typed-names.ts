// Somebody named in a form, by hand or picked: a login, or an agent of the repository's owner by its own name, which is
// how every page there shows it ("platform-head" in harbor/host, lib/format.ts agentNamed). githost#157: a review asked of
// that name was refused, and its reader had to find out what the agent is called in full.

/** `typed` with each bare name's agent beside it, to ask the directory for both at once. */
export function namesToAsk(typed: readonly string[], full: string): string[] {
  return [
    ...new Set(
      typed.flatMap((name) => {
        const agent = agentAt(name, full);
        return agent === undefined ? [name] : [name, agent];
      }),
    ),
  ];
}

/** Whom `name` is, among `ids` by lower-cased login: whoever has that very login, before an agent called that here. */
export function idTyped(
  name: string,
  full: string,
  ids: ReadonlyMap<string, number>,
): number | undefined {
  const agent = agentAt(name, full);
  return (
    ids.get(name.toLowerCase()) ??
    (agent === undefined ? undefined : ids.get(agent.toLowerCase()))
  );
}

function agentAt(name: string, full: string): string | undefined {
  const owner = full.split("/")[0] ?? "";
  return name.includes("/") || owner === "" ? undefined : `${owner}/${name}`;
}

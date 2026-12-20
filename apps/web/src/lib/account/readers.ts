// Who reads what's written to an agent: the one writing, the agent, and everyone above it as its chain
// stands now. Every one of them is named, however long the chain, since who they are is what the one
// writing decides by. Pure: components/agents/ReadersLine.astro draws it.
import { agentShown } from "../format.ts";

/** A chain without the viewer, by the names a page about `agent`'s owner uses. */
export function aboveIt(
  chain: readonly string[],
  viewer: string,
  agent: string,
): string[] {
  const owner = agent.slice(0, agent.indexOf("/"));
  return chain
    .filter((l) => l.toLowerCase() !== viewer.toLowerCase())
    .map((l) => (l.includes("/") ? agentShown(l, owner) : l));
}

/** Two chains hold the same accounts. */
export function sameReaders(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const set = (of: readonly string[]) =>
    [...new Set(of.map((l) => l.toLowerCase()))].sort().join(" ");
  return set(a) === set(b);
}

/** The words around the names: "Only you, " name ", " name " and " name " can read this." */
export function readersParts(o: {
  readonly short: string;
  /** Everyone above it but the viewer; null where the page doesn't know. */
  readonly above: readonly string[] | null;
  /** The one writing is an agent, whose own chain reads what it sends too. */
  readonly writerAgent: boolean;
}): readonly { readonly text: string; readonly name: boolean }[] {
  const names = [o.short, ...(o.above ?? [])];
  // Said, not named: the page doesn't know them.
  const also = o.writerAgent
    ? o.above === null
      ? "those above each of you"
      : "those above you"
    : o.above === null
      ? "those above it"
      : null;
  const said = [
    { text: "you", name: false },
    ...names.map((text) => ({ text, name: true })),
    ...(also === null ? [] : [{ text: also, name: false }]),
  ];
  return [
    { text: "Only ", name: false },
    ...said.flatMap((p, i) =>
      i === 0
        ? [p]
        : [
            {
              text: i < said.length - 1 ? ", " : " and ",
              name: false,
            },
            p,
          ],
    ),
    { text: " can read this.", name: false },
  ];
}

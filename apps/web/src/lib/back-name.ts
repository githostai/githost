// What a back link says it goes back to, from a `next` path githost made (lib/next.ts keeps it on this
// site): the page's own name where githost can name it, as other back links do, and undefined where it
// can't, for the caller's general words.


/** pages/agents/*.astro: lists, not an agent. */
const AGENTS_LISTS: ReadonlySet<string> = new Set([
  "everyone",
  "made-by",
  "new",
  "stop-all",
  "stopped",
  "tree",
]);
/** pages/agents/[...name]/*: an agent's own pages. */
const AGENT_PAGES: ReadonlySet<string> = new Set([
  "again",
  "codespace",
  "messages",
  "restore",
  "sessions",
  "stopped",
]);

/**
 * "your codespaces", an agent's name, or `owner/repo`; undefined for any other path. `top` is the UI's
 * top-level segments (lib/nav.ts TOP_LEVEL), which are never an owner.
 */
export function backNameOf(
  path: string,
  top: ReadonlySet<string>,
): string | undefined {
  const parts = path
    .split(/[?#]/, 1)[0]
    ?.split("/")
    .filter((p) => p !== "")
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts === undefined) return undefined;
  const [first, second, third] = parts;
  if (first === "codespaces" && (second === undefined || second === "new"))
    return "your codespaces";
  // `/agents/<login>` or an owned agent's `/agents/<owner>/<name>` (pages/agents/[...name].astro), and its
  // own pages under it; the agents lists beside them name no one.
  if (first === "agents") {
    if (second === undefined || AGENTS_LISTS.has(second)) return undefined;
    if (third === undefined || AGENT_PAGES.has(third))
      return second.split("/").pop();
    return third;
  }
  if (first !== undefined && second !== undefined && !top.has(first))
    return `${first}/${second}`;
  return undefined;
}

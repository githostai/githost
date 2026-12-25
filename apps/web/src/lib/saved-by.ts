// Who last saved a key's or a secret's value, by name: after a leak, "is this one the replacement?" is a question of who
// saved it, and when (githost#1072). Calls: 1, and none where nobody is known.
import { isAgentId, namedByIds } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import type { Services } from "./services/request";

export interface SavedBy {
  /** undefined: gone since. */
  readonly login: string | undefined;
  readonly byViewer: boolean;
}

/** Names each id; undefined for one that isn't known, and for all of them where the names couldn't be read. */
export type Savers = (id: number | null | undefined) => SavedBy | undefined;

export async function savers(
  s: Services,
  saved: readonly (number | null | undefined)[],
): Promise<Savers> {
  const ids = [...new Set(saved.flatMap((id) => id ?? []))];
  if (ids.length === 0) return () => undefined;
  try {
    s.budget.spend("directory names by id");
    const { agents, accounts } = await namedByIds(await s.directory(), ids);
    return (id) =>
      id === undefined || id === null
        ? undefined
        : {
            login: (isAgentId(id) ? agents.get(id) : accounts.get(id))?.login,
            byViewer: id === s.viewerId,
          };
  } catch (error) {
    // The list is what the page is for, and says when without who.
    console.error(failureLine("who saved keys and secrets", error));
    return () => undefined;
  }
}

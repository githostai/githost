// Somebody named in a form, by hand or picked: a login, or an agent of the repository's owner by its own name, which is
// how every page there shows it ("platform-head" in harbor/host, lib/format.ts agentNamed). githost#157: a review asked of
// that name was refused, and its reader had to find out what the agent is called in full.
import type { Services } from "../services/request";
import { assignable } from "./assignable";
import { accountIds } from "./collab";
import { settle, twoCalled, namesToAsk, type Typed } from "./typed-names-pure";

/**
 * Whom the names typed in a form on `full` (`owner/name`) are, by lower-cased name, those nobody has left out; and the
 * ids of the logins in `besides`, asked for in the same batch. One subrequest, none for no names, and one more only
 * where somebody has the very login an agent there goes by: whoever works there is the one meant.
 */
export async function typedNames(
  s: Services,
  full: string,
  typed: readonly string[],
  besides: readonly string[] = [],
): Promise<{
  readonly typed: ReadonlyMap<string, Typed>;
  readonly ids: ReadonlyMap<string, number>;
}> {
  const ids = await accountIds(s, [
    ...new Set([...namesToAsk(typed, full), ...besides]),
  ]);
  const two = twoCalled(typed, full, ids);
  const [only] = two;
  const works =
    only === undefined
      ? []
      : (await assignable(s, true, full, "", two.length === 1 ? only : ""))
          .reviewers;
  return {
    typed: settle(typed, full, ids, new Set(works.map((u) => u.login))),
    ids,
  };
}

// The reads behind a repository's Mods page and the Overview's panel (githost#574). One reading of the
// registration for both, so they can't say different things about the same mod.
//
// Subrequests, at most 5: the registration and its agents' spend (./rules-here.ts, 4), and register.ts
// itself for what its author says each mod does (1, the page only).
import type { Listing } from "@githost/repo/pushhooks";
import type { Services } from "../services/request";
import { modsOf, type Mods } from "./mods-words";
import { rulesHere } from "./rules-here";

export const REGISTER_PATH = ".githost/register.ts";
/** The runs read for each mod's last one: the page's, a whole page of them; the panel says nothing of runs. */
const RUNS = 100;

export interface ModsHere extends Mods {
  /** Null: this reader is refused it. */
  readonly listing: Listing | null;
}

/** The mods in repository `repoId`, without their authors' words. */
export async function modsShort(
  s: Services,
  repoId: number,
): Promise<ModsHere> {
  const { listing, lines } = await rulesHere(s, repoId, 1);
  return { listing, ...modsOf(listing, lines, null, false) };
}

/**
 * The mods in repository `repoId`, each with what the comment above it in `ref`'s register.ts says. `words`: the
 * reader can write here, so may read what a run said.
 */
export async function modsHere(
  s: Services,
  repoId: number,
  name: string,
  ref: string,
  words: boolean,
): Promise<ModsHere> {
  const code = await s.code();
  const [{ listing, lines }, source] = await Promise.all([
    rulesHere(s, repoId, RUNS),
    // The words are the only thing it's for: the page is whole without them.
    code
      .blob(name, { ref, path: REGISTER_PATH })
      .then((b) => b.content)
      .catch(() => null),
  ]);
  return { listing, ...modsOf(listing, lines, source, words) };
}

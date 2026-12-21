// The reads behind a repository's Mods page and the Overview's panel (githost#574). One reading of the
// registration for both, so they can't say different things about the same mod.
//
// Subrequests, at most 6: the registration and its agents' spend (./rules-here.ts, 4), register.ts itself for
// what its author says each mod does (1, the page only), and the secrets its mods may send (1, the page only,
// for whoever can write here).
import { HttpError } from "@githost/lib/http-error";
import type { Listing, ModSecretGrant } from "@githost/repo/pushhooks";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import { linesNaming, modsOf, type Mods } from "./mods-words";
import { rulesHere, unlessRefused } from "./rules-here";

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

/** Stop the mods in repository `repoId` sending secret `name`; false: they couldn't already. 1 subrequest. */
export async function takeBack(
  s: Services,
  repoId: number,
  name: string,
): Promise<boolean> {
  try {
    await onRepo(s, "repo mod secret", (a) =>
      PushHooksClient.revokeModSecret(a, repoId, name),
    );
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

/** A secret the mods may send, and the lines of register.ts that name it; null: the file couldn't be read. */
export interface SecretHere extends ModSecretGrant {
  readonly lines: readonly number[] | null;
}

/** What the Mods page reads: the mods, and the secrets they may send. */
export interface ModsPage extends ModsHere {
  /** Null: this reader isn't told of them. */
  readonly secrets: readonly SecretHere[] | null;
}

/**
 * The mods in repository `repoId`, each with what the comment above it in `ref`'s register.ts says. `words`: the
 * reader can write here, so may read what a run said. `secrets`: they may list the secrets the mods may send.
 */
export async function modsHere(
  s: Services,
  repoId: number,
  name: string,
  ref: string,
  may: { readonly words: boolean; readonly secrets: boolean },
): Promise<ModsPage> {
  const code = await s.code();
  const [{ listing, lines }, source, granted] = await Promise.all([
    rulesHere(s, repoId, RUNS),
    // The words are the only thing it's for: the page is whole without them.
    code
      .blob(name, { ref, path: REGISTER_PATH })
      .then((b) => b.content)
      .catch(() => null),
    may.secrets
      ? unlessRefused(
          onRepo(s, "repo mod secrets", (a) =>
            PushHooksClient.listModSecrets(a, repoId),
          ),
        )
      : null,
  ]);
  return {
    listing,
    secrets:
      granted?.secrets.map((x) => ({
        ...x,
        lines: source === null ? null : linesNaming(source, x.name),
      })) ?? null,
    ...modsOf(listing, lines, source, may.words),
  };
}

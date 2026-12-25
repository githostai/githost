// The reads behind a repository's Mods page and the Overview's panel (githost#574). One reading of the
// registration for both, so they can't say different things about the same mod.
//
// Subrequests, at most 5: the mods and their agents' spend (./rules-here.ts, 4), and the secrets the mods may
// send (1, the page only, for whoever can write here). A mod's code, for its author's words, comes with the mods.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import type { Listing, ModSecretGrant } from "@githost/repo/pushhooks";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import { refusedByMod } from "../rule-words";
import {
  linesNaming,
  modsOf,
  opensWith,
  refusedOf,
  type Mods,
  type Refused,
} from "./mods-words";
import { rulesHere, unlessRefused } from "./rules-here";
import { saidOnOneLine } from "./said-by-mod";

/** The runs read for each mod's last one: the page's, a whole page of them; the panel says nothing of runs. */
const RUNS = 100;

export interface ModsHere extends Mods {
  /** Null: this reader is refused it. */
  readonly listing: Listing | null;
}

/** The mods in repository `repoId`, each by its author's title, and without what a run said. */
export async function modsShort(
  s: Services,
  repoId: number,
): Promise<ModsHere> {
  const { listing, lines } = await rulesHere(s, repoId, {
    perPage: 1,
    code: true,
  });
  return { listing, ...modsOf(listing, lines, false) };
}

/** What the mod in `file` has refused, as `viewer` may read it; null: unread. 1 subrequest. */
export async function refusedBy(
  s: Services,
  repoId: number,
  file: string,
  viewer: string | undefined,
): Promise<Refused | null> {
  try {
    return refusedOf(
      await onRepo(s, "repo mod refusals", (a) =>
        PushHooksClient.getRefusals(a, repoId, file),
      ),
      viewer,
    );
  } catch (error) {
    console.error(
      failureLine(`mods: what ${file} refused in ${String(repoId)}`, error),
    );
    return null;
  }
}

/** A change made on the website that a mod refused. */
export interface RefusedHere {
  /** What it said, after its name. */
  readonly why: string;
  /** Its file in .githost/mods, without its .ts. */
  readonly file: string;
  /** Who put it in place; null: not known. */
  readonly by: string | null;
}

/**
 * What a page says where a mod refused the change it was asked to make (ModRefused), by the mod's title as its Mods page
 * has it; undefined for anything else. 1 subrequest, for a mod's refusal alone.
 */
export async function modRefused(
  s: Services,
  repoId: number,
  e: unknown,
): Promise<RefusedHere | undefined> {
  const by = e instanceof HttpError ? refusedByMod(e.message) : undefined;
  if (by?.file === undefined) return undefined;
  const listing = await onRepo(s, "repo push-hooks", (a) =>
    PushHooksClient.listPushHooks(a, repoId, { perPage: 1, code: true }),
  ).catch(() => null);
  const { file } = by;
  const mod = listing?.mods.find((m) => m.file === `${file}.ts`);
  const title = mod?.code === undefined ? null : opensWith(mod.code).title;
  return {
    why: by.words(title ?? undefined),
    file,
    by: mod?.landed?.by ?? null,
  };
}

/** The same in one line, where only text can go. */
export const inOneLine = ({ why, by }: RefusedHere, viewer?: string): string =>
  by === null
    ? saidOnOneLine(why)
    : `${saidOnOneLine(why)} ${by.toLowerCase() === viewer?.toLowerCase() ? "You" : by} set this mod up.`;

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

/** A secret some mods may send, and where each of them names it. */
export interface SecretHere extends Omit<ModSecretGrant, "mods"> {
  readonly mods: readonly {
    readonly file: string;
    /** From the repository's root; null: there's no such mod here now. */
    readonly path: string | null;
    readonly lines: readonly number[];
  }[];
}

/** What the Mods page reads: the mods, and the secrets they may send. */
export interface ModsPage extends ModsHere {
  /** Null: this reader isn't told of them. */
  readonly secrets: readonly SecretHere[] | null;
}

/**
 * The mods in repository `repoId`, each with what its author's comments say. `words`: the reader can write here,
 * so may read what a run said. `secrets`: they may list the secrets the mods may send.
 */
export async function modsHere(
  s: Services,
  repoId: number,
  may: { readonly words: boolean; readonly secrets: boolean },
): Promise<ModsPage> {
  const [{ listing, lines }, granted] = await Promise.all([
    rulesHere(s, repoId, { perPage: RUNS, code: true }),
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
        mods: x.mods.map((file) => {
          const mod = listing?.mods.find((m) => m.file === file);
          return {
            file,
            path: mod?.path ?? null,
            lines: linesNaming(mod?.code ?? "", x.name),
          };
        }),
      })) ?? null,
    ...modsOf(listing, lines, may.words),
  };
}

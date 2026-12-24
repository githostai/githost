// Whether a status may be shown on this repository's pages, by what else its words name:
//
// - Whoever has a role here reads it while every other repository named is public. Naming one tells
//   them of nothing they can't already see.
// - Anyone else reads it only while each of those also shows everyone what agents say about it: one
//   repository's administrator choosing that says nothing about another's.
//
// What the words named is kept by id from when they were said: a repository can be renamed and its old
// name taken by another. How each stands is asked of its owner's Tenant at every read, never kept, so
// nothing has to arrive here for a change there to take the words down. Anything that can't be told is
// a no.
//
// How each stood when it was said is kept too (whenSaid): one that names a repository that wasn't public
// then is never shown here.
import { failureLine } from "@githost/lib/failure-line";
import * as DirectoryRead from "@githost/directory/read";
import type * as Repo from "../repo/repo.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Directory from "../tenant/directory/directory.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as SaidNamed from "./said-named.ts";

/** The most Tenants one read asks. A repository of any other owner counts as one that isn't public. */
const MAX_TENANTS = 4;

/** Who reads: someone with a role here, or someone without. */
type SaidReader = "inside" | "outside";

/** The other repositories that may be named to each kind of reader. */
type SaidOpen = Readonly<Record<SaidReader, ReadonlySet<number>>> & {
  /** Those whose owner's Tenant couldn't answer: in neither set, though they may belong there. */
  readonly untold: ReadonlySet<number>;
};

/**
 * What `text` names besides this repository (said-named.ts, 1 call at most). `first` is the repository
 * of the issue it names first, when that's another: its words may name it only as `#12`.
 */
async function namesOf(
  context: Repo.Context,
  text: string,
  first: number | null,
): Promise<SaidNamed.Named> {
  const [named = "hidden"] = await SaidNamed.repos(
    context.directory,
    [{ text, issueRepo: null }],
    context.env.PUBLIC_ORIGIN,
  );
  if (named === "hidden") return named;
  const others = new Set(first === null ? named : [first, ...named]);
  others.delete(context.entity.repoId);
  return [...others];
}

/**
 * Which of `ids` may be named to each reader now, as each owner's Tenant has it: the directory's read of
 * whose they are (1) and each Tenant (1, at most MAX_TENANTS). One that can't answer says none may.
 */
async function openAmong(
  context: Repo.Context,
  ids: readonly number[],
): Promise<SaidOpen> {
  const asked = [...new Set(ids)].slice(0, DirectoryRead.MAX_LOOKUP);
  const untold = new Set<number>();
  const none = { public: [], shown: [] };
  const open = (answers: readonly Directory.ShownAnswer[]): SaidOpen => ({
    inside: new Set(answers.flatMap((a) => a.public)),
    outside: new Set(answers.flatMap((a) => a.shown)),
    untold,
  });
  if (asked.length === 0) return open([]);
  const { env } = context;
  const { repos } = await DirectoryRead.tenantsOf(context.directory, [], asked);
  const of = new Map<number, number[]>();
  for (const id of asked) {
    const tenantId = repos.get(id);
    if (tenantId === undefined) continue;
    const held = of.get(tenantId);
    if (held !== undefined) held.push(id);
    else if (of.size < MAX_TENANTS) of.set(tenantId, [id]);
  }
  if (of.size === 0) return open([]);
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "shown", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const answers = await Promise.all(
    [...of].map(async ([tenantId, held]) => {
      try {
        return await TenantClient.shownRepos(
          { TenantDomain: env.TenantDomain, token },
          { tenantId },
          held,
        );
      } catch (error) {
        console.error(
          failureLine("said: which are shown, t" + String(tenantId), error),
        );
        for (const id of held) untold.add(id);
        return none;
      }
    }),
  );
  return open(answers);
}

/**
 * What's kept of a status said now, in a repository of this visibility: what it names, "hidden" for good
 * when one of those isn't public, and who could read all of it, null where a Tenant couldn't say.
 */
function whenSaid(
  names: SaidNamed.Named,
  open: SaidOpen,
  visibility: Repo.Visibility,
): {
  readonly names: SaidNamed.Named;
  readonly visibility: Repo.Visibility | null;
} {
  if (names === "hidden") return { names, visibility };
  if (names.some((id) => !open.inside.has(id) && !open.untold.has(id)))
    return { names: "hidden", visibility };
  return {
    names,
    visibility: names.some((id) => open.untold.has(id)) ? null : visibility,
  };
}

type SaidNames = SaidNamed.Named;

export type { SaidNames as Names, SaidOpen as Open, SaidReader as Reader };
export { MAX_TENANTS, namesOf, openAmong, whenSaid };

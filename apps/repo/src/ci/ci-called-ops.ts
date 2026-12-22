// The reusable workflows a run calls in other repositories (githost#578): whose each is, then the files.
// One of this repository's owner's (or this one, at another ref) is a repository here, and its object
// lends the file or says why not (ci-lend-ops.ts). Any other owner's is on github.com, read by the engine
// (apps/engine/src/called-files.ts). A name on github.com and the same name here may be two people, so a
// call that means a past owner of this repository, or an owner of the one it's a fork of, is never read
// there: it's refused, saying what to write.
import type * as Plan from "@githost/engine/plan";
import { MAX_CALLED } from "@githost/engine/routes";
import type * as Directory from "../repo/directory-port.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiLendOps from "./ci-lend-ops.ts";
import { messageOf } from "./ci-retry.ts";

/** The most of its owner's other repositories the calls of one event may name. */
const MAX_LENDERS = 4;
/** Subrequests `read` makes at most: the directory's, the engine's, each lender's, and its own files'. */
const READ_COST = 2 + MAX_LENDERS + CiLendOps.LEND_COST;
/** Past owners looked at; a repository that has moved more often reads nothing elsewhere. */
const PAST_OWNERS = 90;
/** Tries after which a github.com that doesn't answer fails the calls, since the event's other runs wait too. */
const READ_TRIES = 5;

/** A called file at the commit it was read at, or why it can't be had: for the run to say. */
type CiCalled =
  | {
      readonly commit: Repo.Oid;
      readonly content: string;
      readonly here: boolean;
    }
  | { readonly why: string };

/** The commit's own are named by path, another repository's by its whole `uses`. */
const isElsewhere = (call: string): boolean =>
  !call.startsWith(".github/workflows/");

const ownerOf = (uses: string): string =>
  uses.slice(0, uses.indexOf("/")).toLowerCase();

/** Why a call of `kin`'s past or parent's owner isn't read from github.com; undefined for a stranger's. */
function familyWhy(
  repo: string,
  uses: string,
  kin: Directory.Kin,
  past: readonly number[],
): string | undefined {
  const name = ownerOf(uses);
  const id = kin.ids.get(name);
  if (id === undefined) return undefined;
  const now = repo.slice(0, repo.lastIndexOf("/"));
  if (kin.parentOwners.includes(id))
    return (
      "this repository is a fork of one that is or was " +
      name +
      "'s here, and that name on github.com may be somebody else's, so nothing was read from there. Write ./.github/workflows/<file> for this repository's own copy"
    );
  if (past.includes(id) || kin.movedFrom.includes(id))
    return (
      "this repository was " +
      name +
      "'s and is " +
      now +
      "'s now, and the old name on github.com may be somebody else's, so nothing was read from there. Write ./.github/workflows/<file> for a workflow of this repository's"
    );
  return undefined;
}

/**
 * The files of those of `calls` that are in other repositories, by `uses`, each at the commit its ref
 * names now; at the one `kept` has for it, when some of a run's jobs run again. At most READ_COST
 * subrequests, none when there's no such call. A throw is tried again later: `tries` is how often it
 * has been, and after READ_TRIES each call that can't be read says why instead.
 */
async function read(
  context: Repo.Context,
  repo: string,
  calls: readonly string[],
  kept: readonly Ci.CalledFrom[],
  tries: number,
): Promise<ReadonlyMap<string, CiCalled>> {
  const out = new Map<string, CiCalled>();
  const wanted = [...new Set(calls.filter(isElsewhere))];
  if (wanted.length === 0) return out;
  for (const uses of wanted.slice(MAX_CALLED))
    out.set(uses, {
      why:
        "the workflows this event starts call more than " +
        String(MAX_CALLED) +
        " in other repositories, the most githost reads for one",
    });
  const { sql, ports, entity } = context;
  const past = RepoSql.selectPastOwners(sql, PAST_OWNERS + 1);
  const some = wanted.slice(0, MAX_CALLED);
  const kin = await ports.directory.kin(
    entity.repoId,
    entity.parentId,
    [entity.ownerId, entity.tenantId, ...past.slice(0, PAST_OWNERS)],
    some.map(ownerOf),
    some.map((uses) => {
      const [owner = "", name = ""] = CiLendOps.partsOf(uses).repo.split("/");
      return { owner, name };
    }),
  );
  const at = new Map(kept.map((c) => [c.uses, c.commit]));
  // What's asked, to the call it's for: a kept commit in its ref's place.
  const theirs = new Map<string, string>();
  const ours = new Map<number, Map<string, string>>();
  for (const [i, uses] of some.entries()) {
    const commit = at.get(uses);
    const ask =
      commit === undefined
        ? uses
        : uses.slice(0, uses.indexOf("@") + 1) + commit;
    const owner = kin.ids.get(ownerOf(uses));
    if (owner === entity.ownerId || owner === entity.tenantId) {
      const id = kin.repos[i];
      const asked = id === undefined ? undefined : ours.get(id);
      if (id === undefined)
        out.set(uses, {
          why: CiLendOps.notLent(CiLendOps.partsOf(uses).repo),
        });
      else if (asked !== undefined) asked.set(uses, ask);
      else if (
        id !== entity.repoId &&
        [...ours.keys()].filter((k) => k !== entity.repoId).length ===
          MAX_LENDERS
      )
        out.set(uses, {
          why:
            "the workflows this event starts call those of more than " +
            String(MAX_LENDERS) +
            " of its owner's other repositories, the most githost reads for one",
        });
      else ours.set(id, new Map([[uses, ask]]));
      continue;
    }
    const why =
      past.length > PAST_OWNERS
        ? "this repository has moved between too many owners for githost to tell whose name this is, so nothing was read from github.com. Write ./.github/workflows/<file> for a workflow of this repository's"
        : familyWhy(repo, uses, kin, past);
    if (why !== undefined) out.set(uses, { why });
    else theirs.set(uses, ask);
  }
  const from: Ci.LendFrom = {
    repoId: entity.repoId,
    ownerId: entity.ownerId,
    visibility: entity.visibility,
  };
  await Promise.all([
    settle(out, theirs, false, "github.com", tries, async (uses) =>
      ports.planner.called({ uses }),
    ),
    ...[...ours].map(([id, asked]) =>
      settle(out, asked, true, "its repository", tries, async (uses) => {
        const lent =
          id === entity.repoId
            ? await CiLendOps.lend(context, { from, uses })
            : await ports.planner.lent(id, { from, uses });
        return lent === "gone"
          ? {
              files: uses.map((u) => ({
                uses: u,
                why: CiLendOps.notLent(CiLendOps.partsOf(u).repo),
              })),
            }
          : lent;
      }),
    ),
  ]);
  return out;
}

/**
 * Each of `asked` (a call, and what's asked for it) put in `out` as `get` answers. A throw is `get`'s
 * until READ_TRIES are over, then each call's to say, naming `where`.
 */
async function settle(
  out: Map<string, CiCalled>,
  asked: ReadonlyMap<string, string>,
  here: boolean,
  where: string,
  tries: number,
  get: (uses: readonly string[]) => Promise<Plan.Called>,
): Promise<void> {
  if (asked.size === 0) return;
  let files: readonly Plan.CalledFile[];
  try {
    ({ files } = await get([...new Set(asked.values())]));
  } catch (error) {
    if (tries < READ_TRIES) throw error;
    for (const uses of asked.keys())
      out.set(uses, {
        why:
          "it couldn't be read from " +
          where +
          " in " +
          String(tries + 1) +
          " tries (" +
          messageOf(error) +
          "). Run it again later",
      });
    return;
  }
  const got = new Map(files.map((f) => [f.uses, f]));
  for (const [uses, ask] of asked) {
    const f = got.get(ask);
    if (f === undefined) throw new Error("nothing was answered for " + ask);
    out.set(
      uses,
      f.why === undefined
        ? { commit: f.commit, content: f.content, here }
        : { why: f.why },
    );
  }
}

export type { CiCalled as Read };
export { READ_COST, READ_TRIES, read };

// The reusable workflows a run calls in other repositories (githost#578): whose each is, then the files,
// read from github.com by the engine (apps/engine/src/called-files.ts). A name on github.com and the
// same name here may be two people, so a call that means a repository of this one's family (its owner's,
// a past owner's, the one it's a fork of) is never read there: it's refused, saying what to write.
import type * as Plan from "@githost/engine/plan";
import { MAX_CALLED } from "@githost/engine/routes";
import type * as Directory from "../repo/directory-port.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import { messageOf } from "./ci-retry.ts";

/** Subrequests `read` makes at most: the directory's, then the engine's. */
const READ_COST = 2;
/** Past owners looked at; a repository that has moved more often reads nothing elsewhere. */
const PAST_OWNERS = 90;
/** Tries after which a github.com that doesn't answer fails the calls, since the event's other runs wait too. */
const READ_TRIES = 5;

/** A called file at the commit it was read at, or why it can't be had: for the run to say. */
type CiCalled =
  | { readonly commit: Repo.Oid; readonly content: string }
  | { readonly why: string };

/** The commit's own are named by path, another repository's by its whole `uses`. */
const isElsewhere = (call: string): boolean =>
  !call.startsWith(".github/workflows/");

const ownerOf = (uses: string): string =>
  uses.slice(0, uses.indexOf("/")).toLowerCase();

/** Why a call of one of `kin`'s repositories isn't read from github.com; undefined for a stranger's. */
function familyWhy(
  context: Repo.Context,
  repo: string,
  uses: string,
  kin: Directory.Kin,
  past: readonly number[],
): string | undefined {
  const { ownerId, tenantId } = context.entity;
  const name = ownerOf(uses);
  const id = kin.ids.get(name);
  if (id === undefined) return undefined;
  const now = repo.slice(0, repo.lastIndexOf("/"));
  if (id === ownerId || id === tenantId)
    return (
      "githost calls a reusable workflow of this commit's own, or of another owner's public repository on github.com, and not yet one of " +
      name +
      "'s other repositories here. Copy it into this repository and write ./.github/workflows/<file>"
    );
  if (kin.parentOwners.includes(id))
    return (
      "This repository is a fork of one that is or was " +
      name +
      "'s here, and that name on github.com may be somebody else's, so nothing was read from there. Write ./.github/workflows/<file> for this repository's own copy"
    );
  if (past.includes(id) || kin.movedFrom.includes(id))
    return (
      "This repository was " +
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
 * has been, and after READ_TRIES each call says why instead.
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
        "The workflows this event starts call more than " +
        String(MAX_CALLED) +
        " in other repositories, the most githost reads for one",
    });
  const { sql, ports, entity } = context;
  const past = RepoSql.selectPastOwners(sql, PAST_OWNERS + 1);
  if (past.length > PAST_OWNERS)
    return new Map(
      wanted.map((uses) => [
        uses,
        {
          why: "This repository has moved between too many owners for githost to tell whose name this is, so nothing was read from github.com. Write ./.github/workflows/<file> for a workflow of this repository's",
        },
      ]),
    );
  const some = wanted.slice(0, MAX_CALLED);
  const kin = await ports.directory.kin(
    entity.repoId,
    entity.parentId,
    [entity.ownerId, entity.tenantId, ...past],
    some.map(ownerOf),
  );
  const at = new Map(kept.map((c) => [c.uses, c.commit]));
  // What's asked of github.com, to the call it's for: a kept commit in its ref's place.
  const asked = new Map<string, string>();
  for (const uses of some) {
    const why = familyWhy(context, repo, uses, kin, past);
    const commit = at.get(uses);
    if (why !== undefined) out.set(uses, { why });
    else
      asked.set(
        uses,
        commit === undefined
          ? uses
          : uses.slice(0, uses.indexOf("@") + 1) + commit,
      );
  }
  if (asked.size === 0) return out;
  let files: readonly Plan.CalledFile[];
  try {
    ({ files } = await ports.planner.called({
      uses: [...new Set(asked.values())],
    }));
  } catch (error) {
    if (tries < READ_TRIES) throw error;
    for (const uses of asked.keys())
      out.set(uses, {
        why:
          "It couldn't be read from github.com in " +
          String(tries + 1) +
          " tries (" +
          messageOf(error) +
          "). Run it again later",
      });
    return out;
  }
  const got = new Map(files.map((f: Plan.CalledFile) => [f.uses, f]));
  for (const [uses, ask] of asked) {
    const f = got.get(ask);
    if (f === undefined) throw new Error("the engine didn't answer for " + ask);
    out.set(
      uses,
      f.why === undefined
        ? { commit: f.commit, content: f.content }
        : { why: f.why },
    );
  }
  return out;
}

export type { CiCalled as Read };
export { READ_COST, READ_TRIES, read };

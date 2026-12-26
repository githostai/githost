// An owned agent's place in its tree, shown on the agent's user: ours, on GitHub's user. auth's tree is ids only; its
// people and repositories are named in one directory batch.

import type { Cascade, Stopped, Tree } from "@githost/auth/agents";
import { iso } from "@githost/github-shapes/time";
import type { Deps } from "./deps.ts";
import { namesOf, type Names } from "./names.ts";

/** A cascade under way, in its wire names. */
function cascadeJson(c: Cascade) {
  if (c.kind === "retire")
    return {
      kind: c.kind,
      started_at: iso(c.startedAt),
      remaining: {
        phase: c.phase,
        children_moved: c.childrenMoved,
        items_handed: c.itemsHanded,
      },
    };
  return { kind: c.kind, started_at: iso(c.startedAt), revoked: c.revoked };
}

/** A login, or `#id` for one the directory no longer names. */
const loginOf = (names: Names, id: number): string =>
  names.accounts.get(id)?.login ?? "#" + String(id);

/**
 * Why it's stopped: someone stopped it, or its creator left its organization. For a reader auth doesn't
 * tell that, only that it's unavailable.
 */
function stoppedJson(s: Stopped, names: Names) {
  if (s.reason === "stopped")
    return {
      reason: s.reason,
      by: s.by,
      at: iso(s.at),
      why: s.why ?? null,
      // They said why, and this token doesn't read it.
      ...(s.whyWithheld === true ? { why_withheld: true } : {}),
    };
  if (s.reason === "creator_left")
    return { reason: s.reason, org: loginOf(names, s.orgId) };
  return { reason: s.reason };
}

/** Every account id a tree names. */
function peopleOf(t: Tree): number[] {
  const ids = [...t.chain];
  if (t.creatorId !== null) ids.push(t.creatorId);
  if (t.stopped?.reason === "creator_left") ids.push(t.stopped.orgId);
  return ids;
}

/**
 * The agent's tree on its user: creator and chain (agents in it as `owner/name` Bots), retirement,
 * cascade for anyone who sees the agent, and its stop as auth answered it (who and why only for whoever
 * may read its sessions), so rest decides nothing here. Calls: the directory's read of its names (1).
 */
export async function agentTree(deps: Deps, t: Tree) {
  const names = await namesOf(deps, [], peopleOf(t));
  const creator =
    t.creatorId === null ? undefined : names.accounts.get(t.creatorId);
  return {
    creator:
      creator === undefined ? null : { login: creator.login, id: creator.id },
    // A link the directory no longer names (a deletion in flight) is left out, never invented.
    chain: t.chain.flatMap((id) => {
      const a = names.accounts.get(id);
      return a === undefined
        ? []
        : [{ login: a.login, id: a.id, type: a.type }];
    }),
    // Retired: when, by whom (a login as it was then; null: auth, for nobody named), and what its
    // budget had left, given back to its creator (null: it had no budget).
    ...(t.retired === null
      ? {}
      : {
          retired_at: iso(t.retired.at),
          retired_by: t.retired.by,
          returned_usd:
            t.retired.returned === null ? null : t.retired.returned / 1_000_000,
        }),
    // Kept and restorable, unlike a retired one, so it's said apart (githost#1012). Left out as `stopped` is.
    ...(t.revokedAt === undefined
      ? {}
      : { revoked_at: t.revokedAt === null ? null : iso(t.revokedAt) }),
    cascade: t.cascade === null ? null : cascadeJson(t.cascade),
    // Left out, stopped or not, for whoever doesn't see it among its owner's agents.
    ...(t.stopped === undefined
      ? {}
      : { stopped: t.stopped === null ? null : stoppedJson(t.stopped, names) }),
  };
}

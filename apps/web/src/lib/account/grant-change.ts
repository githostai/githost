// Changing what an agent may do from its page. Every change goes through here: the grant it has with one
// thing changed, sent back with the version its reader saw, so nothing else in it moves and nobody's
// change is lost under another's.
import type * as Agents from "@githost/auth/agents";
import { GRANT_PERMISSIONS } from "@githost/lib/claims";

/** What no grant means for a person's agent, written out: everything its roles allow. */
const EVERYTHING: Agents.Grant = {
  scopes: Object.fromEntries(
    GRANT_PERMISSIONS.map((p) => [p, "write"] as const),
  ),
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: true,
};

/** Whether `g` limits nothing, so a person's agent needs no grant to have it. */
const limitsNothing = (g: Agents.Grant): boolean =>
  GRANT_PERMISSIONS.every((p) => g.scopes[p] === "write") &&
  g.repos === "all" &&
  g.refs === null &&
  g.paths === null &&
  g.expiresAt === null &&
  g.makesRepos &&
  (g.models ?? null) === null &&
  (g.effort ?? null) === null;

/**
 * The grant `read` becomes when the agent may, or may no longer, make and start agents; null for no
 * grant. Undefined where that's so already, and there's nothing to save. `org` is whether an
 * organization owns it: there, no grant is nearly nothing rather than everything, so it's never sent.
 */
export function startingAgents(
  read: Agents.GrantAnswer,
  may: boolean,
  org: boolean,
): Agents.Grant | null | undefined {
  const has = read.covers ?? EVERYTHING;
  if ((has.scopes["agents"] === "write") === may) return undefined;
  const { agents: _, ...rest } = has.scopes;
  const next: Agents.Grant = {
    ...has,
    scopes: may ? { ...rest, agents: "write" } : rest,
  };
  return !org && limitsNothing(next) ? null : next;
}

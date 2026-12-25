// Beside lib/reach.ts, which is in the comment box's script: this is for the server alone.
import { isGone } from "./cant-act.ts";
import { ownersOf, type Pull } from "./collab.ts";

/**
 * The agent a comment on `pull` wakes though it names nobody, as the repository decides it (githost#1062): the one that
 * opened it, for its own person, or for a person who can write there where the agent is an organization's.
 */
export function hearsUnnamed(
  pull: Pick<Pull, "user" | "provenance">,
  me: { readonly name: string; readonly kind: string } | null,
  writes: boolean,
): string | undefined {
  const { user } = pull;
  if (
    me === null ||
    me.kind !== "user" ||
    user.type !== "Bot" ||
    isGone(user.waits?.why)
  )
    return undefined;
  const own =
    ownersOf(pull.provenance, [user]).get(user.login)?.toLowerCase() ===
    me.name.toLowerCase();
  return own || (user.agent_owner?.type === "Organization" && writes)
    ? user.login
    : undefined;
}

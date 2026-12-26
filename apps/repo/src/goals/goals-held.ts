// Whose agents have an issue or pull request here as their goal, as one person or agent may be told it (githost#1131):
// before they comment (issues-ops.ts hearUnnamed), and before they close it (said-ops.ts issues, githost#1142).
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import type * as Repo from "../repo/repo.ts";
import * as GoalsSql from "./goals-sql.ts";
import type * as Goals from "./goals.ts";

/** Who asks. */
interface Asker {
  readonly accountId: Repo.AccountId;
  /** The organization that owns the repository, where they belong to it. */
  readonly ofOrg?: Repo.AccountId | undefined;
  /** They can write here now. */
  readonly writes: boolean;
}

/**
 * Is agent `agentId`, whose owner is `ownerId`, the asker's own? Its person is its owner, whatever their role
 * here. An organization's agent has none this repository knows of, so there it's any person who can write. Never
 * an agent's own words, or two agents would wake each other without end.
 */
function isTheirs(
  asker: Asker,
  agentId: Repo.AccountId,
  ownerId: Repo.AccountId | null,
): boolean {
  const by = asker.accountId;
  return (
    isAgentId(agentId) &&
    ownerId !== null &&
    !isAgentId(by) &&
    (by === ownerId || (asker.ofOrg === ownerId && asker.writes))
  );
}

/**
 * Did the asker set the goal an agent `held` has here? They did it themselves, or an agent of theirs did. As with an
 * assignment (issues-ops.ts gaveIt), only from somebody who can write here now. Only those above an agent set its goal,
 * so two agents never wake each other by it.
 */
const setIt = (asker: Asker, held: Goals.Held): boolean =>
  asker.writes &&
  (held.setBy === asker.accountId ||
    isTheirs(asker, held.setBy, held.setByPerson));

/** The agents whose goal `number` is that answer to the asker, the newest told first, at most `most`: never the asker itself. */
function answering(
  sql: SqlStorage,
  number: number,
  asker: Asker,
  most: number = GoalsSql.MAX_HELD,
): Goals.Held[] {
  const { accountId: by, ofOrg } = asker;
  return GoalsSql.selectOn(
    sql,
    number,
    ofOrg === undefined || ofOrg === by ? [by] : [by, ofOrg],
    most,
  )
    .filter(
      (h) =>
        h.agentId !== by &&
        (isTheirs(asker, h.agentId, h.ownerId) || setIt(asker, h)),
    )
    .slice(0, most);
}

export { answering, isTheirs, type Asker };

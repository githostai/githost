// Whose run it is, as an environment's reviewers are held to it (githost#579): who set it going, and whom
// each of them answers to.
import type * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import type * as Ci from "./ci.ts";

/** Who set a run going, as the approval's rule reads them. */
type Side = Pick<Acts.Def, "accountId" | "ownerId" | "chain">;

/** Everyone who set run `run` going: who started it, who ran it again, and whoever set those off. */
function startersOf(sql: Repo.Context["sql"], run: Ci.RunVal): Side[] {
  const acts = [1, run.attempt].flatMap((attempt) => {
    const id = CiDispatchSql.selectActOf(sql, run.runId, attempt);
    if (id === undefined) return [];
    const act = ActsSql.select(sql, id);
    return [act, ...ActsSql.selectCauses(sql, act)];
  });
  return [
    ...acts,
    ...[run.actor, run.triggeringActor].map((a) => ({ ...a, chain: [] })),
  ].filter((a) => a.accountId !== null);
}

/** An account and everyone it answers to. */
const lineOf = (s: Side): ReadonlySet<Repo.AccountId> =>
  new Set(
    [s.accountId, s.ownerId, ...s.chain].filter(
      (id): id is Repo.AccountId => id !== null,
    ),
  );

export type { Side };
export { lineOf, startersOf };

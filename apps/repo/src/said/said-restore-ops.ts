// What restored statuses name, put back once the repositories they name are here.
//
// A status is shown by what its words name (said-names-ops.ts), kept by id from when it was said. A
// restore gives every repository a new id, and one named may come back after the status that names it.
// So each id is kept moved past any this instance gives (restore-remap.ts), where it stands for no
// repository and the status isn't shown, until the restore says which repository it is here. From then
// the usual rule judges it. One whose repository didn't come back stays as it was: never shown.
//
// By id and never by the words again: a name in them may be another repository's by now.
import { ELSEWHERE } from "../export/restore-remap.ts";
import type * as Repo from "../repo/repo.ts";
import type { Issue } from "../tenant/status/status.ts";
import type * as Said from "./said.ts";
import * as SaidSql from "./said-sql.ts";

/**
 * `POST /statuses/names`. Only an id still moved is changed, so this can't change what a status said here
 * names, and the same again changes nothing.
 */
function name(
  { storage, sql }: Repo.Context,
  { seqs, repositories }: Said.RestoredNames,
): { readonly named: number } {
  const here = new Map(repositories.map((r) => [ELSEWHERE + r.was, r.is]));
  const idOf = (id: number): number => here.get(id) ?? id;
  return storage.transactionSync(() => {
    let named = 0;
    for (const seq of seqs) {
      const row = SaidSql.selectNames(sql, seq);
      if (row === undefined || !row.names.some((id) => here.has(id))) continue;
      const first: Issue | null =
        row.first === null
          ? null
          : { ...row.first, repoId: idOf(row.first.repoId) };
      SaidSql.updateNames(sql, seq, { names: row.names.map(idOf), first });
      named++;
    }
    return { named };
  });
}

export { name };

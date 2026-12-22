// An agent's sessions made past ones, as its later starts make them once it has had enough.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";

/** Every ended session `accountId` has moves to the past, behind KEEP_SESSIONS newer ones (`newer-0` on). */
function makePast(sql: SqlStorage, accountId: number): void {
  const at = Date.now();
  for (let i = 0; i < Session.KEEP_SESSIONS; i++) {
    const ref = { accountId, id: "newer-" + String(i) };
    SessionSql.insert(
      sql,
      {
        ...ref,
        runner: "r1",
        runnerOwnerId: ACCOUNTS.person,
        startedBy: ACCOUNTS.person,
        goal: null,
        message: null,
        renews: null,
        resumes: null,
        metered: false,
        place: "computer",
      },
      at + i,
    );
    SessionSql.move(sql, ref, "ended", at + i, { why: "stopped" });
  }
  for (;;) {
    const past = SessionSql.prune(
      sql,
      accountId,
      (session) =>
        MachineSql.selectSessionMachine(sql, accountId, session)?.askedId ??
        null,
    );
    if (past.length === 0) return;
    MachineSql.deleteSessionMachines(sql, accountId, past);
  }
}

export { makePast };

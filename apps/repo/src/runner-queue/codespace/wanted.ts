// Whose machine a runner's boot is for, and whether a codespace's person waits for it to come up. Apart
// from codespace-ops.ts, which imports the boot, since the boot reads these.
import type * as Ctx from "../runner-queue-context.ts";
import * as CodespaceSql from "./codespace-sql.ts";

/**
 * Whose machine is asked for, as the engine is told; undefined for a computer of somebody's own. A
 * codespace's idle time is read here (1 R).
 */
function userOf(context: Ctx.Context): Ctx.MachineUser | undefined {
  const { kind, agentId, name } = context.entity;
  if (kind !== "codespace") return agentId === null ? undefined : { agentId };
  const settings = CodespaceSql.select(context.sql);
  return settings === undefined
    ? undefined
    : { codespace: name, idleMinutes: settings.idleMinutes };
}

/** Whether its person waits for their codespace to come up; never for any other runner. */
const wanted = (context: Ctx.Context): boolean =>
  context.entity.kind === "codespace" &&
  (CodespaceSql.select(context.sql)?.wantedAt ?? null) !== null;

/** Its person waits no longer: it's up, or won't be. */
function unwant(context: Ctx.Context): void {
  if (context.entity.kind === "codespace")
    CodespaceSql.setWanted(context.sql, null);
}

export { unwant, userOf, wanted };

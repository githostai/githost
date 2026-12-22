// What an agent's session has listening, taken from its runner and read by who may open its machine.
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as SessionApps from "./session-apps.ts";
import * as SessionAppsSql from "./session-apps-sql.ts";

/** PUT /session/:id/apps: from the runner that has the agent's open session, and for no other session. */
function put(
  access: Account.ContextAccess,
  session: string,
  body: unknown,
  now: number,
): SessionApps.Taken {
  const apps = SessionApps.parseApps(body);
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    return { refused: "no-session" };
  const { claims } = caller.opened;
  const { accountId } = context.entity;
  const open = SessionSql.selectOpen(context.sql, accountId);
  if (
    open === undefined ||
    open.id !== session ||
    open.runner !== claims.runner ||
    open.runnerOwnerId !== claims.owner
  )
    return { refused: "no-session" };
  SessionAppsSql.put(context.sql, accountId, {
    session,
    apps: JSON.stringify(apps),
    at: now,
  });
  return { at: now };
}

/** GET /session/apps: by the machine rule, 404 or 403 to anyone else. Null once the session has ended. */
async function read(
  access: Account.ContextAccess,
): Promise<SessionApps.Held | null> {
  const { agent } = await SessionOps.requireMachineOpener(access, false);
  const { sql } = access.context;
  const open = SessionSql.selectOpen(sql, agent.accountId);
  const held = SessionAppsSql.select(sql, agent.accountId);
  if (open === undefined || held === undefined || held.session !== open.id)
    return null;
  // Written by put alone, from what parseApps let through.
  const apps: unknown = JSON.parse(held.apps);
  return {
    session: held.session,
    running: open.state === "running",
    apps: SessionApps.parseApps({ apps }),
    at: held.at,
  };
}

export { put, read };

// Letting a person's browser into a port of an agent's machine (port.ts says how the three calls meet).
import { appPath, isPort } from "@githost/lib/app-address";
import { importSigningKey } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";
import { signPortGrant } from "@githost/lib/port-grant";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Credential from "../credential/credential.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as Machine from "../machine/machine.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as Port from "./port.ts";
import * as PortClient from "./port-client.ts";
import * as PortSql from "./port-sql.ts";

const SHA256 = /^[0-9a-f]{64}$/;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** The one refusal of a code or a pass, whatever is wrong with it. */
const refused = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The port a body names. */
function atOf(body: Record<string, unknown>): Port.At {
  const { agentId, port } = body;
  if (!AccountOps.isId(agentId)) throw invalid("agentId: an agent's id");
  if (typeof port !== "number" || !isPort(port))
    throw invalid("port: 1 to 65535");
  return { agentId, port };
}

function textOf(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || value === "" || value.length > 512)
    throw invalid(name + ": text");
  return value;
}

function recordOf(body: unknown): Record<string, unknown> {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return body;
}

/** Whether the web session `tokenId` is one its person signed in to, and still stands, as they do. */
function sessionStands(
  context: Account.Context,
  tokenId: string,
  now: number,
): boolean {
  const entity = CredentialOps.refreshEntity(context);
  const token = CredentialSql.select(context.sql, {
    accountId: entity.accountId,
    tokenId,
  });
  return (
    entity.type === "User" &&
    entity.revokedAt === null &&
    token !== undefined &&
    token.kind === "s" &&
    token.openedBy === null &&
    Credential.isLive(token, now)
  );
}

/**
 * POST /ports/code: a one-use code for the person asking, from the browser they signed in with: `session`
 * is that browser's own session token, which only githost's web Worker has, so the pass the code becomes
 * ends with it. Whether they may open the machine is asked at every grant, not here.
 */
async function mintCode(
  access: Account.ContextAccess,
  body: unknown,
  now: number,
): Promise<{ readonly code: string }> {
  const { context } = access;
  const accountId = context.entity.accountId;
  const principal = AccountOps.principalOf(access);
  if (principal?.kind !== "user" || principal.id !== accountId)
    throw new HttpError({
      status: 403,
      type: "machine-person-only",
      message: "Only a person opens an agent's machine, from its page",
    });
  AccountOps.requireSignedInPerson(
    access,
    "Opening an app in an agent's machine takes you, signed in to githost: open it in your browser.",
  );
  const asked = recordOf(body);
  const at = atOf(asked);
  const state = textOf(asked, "state");
  if (!SHA256.test(state)) throw invalid("state: a SHA-256, in hex");
  const path = appPath(typeof asked["path"] === "string" ? asked["path"] : "/");
  const code = Port.mint("code", accountId);
  const [session, hash] = await Promise.all([
    Credential.hash(textOf(asked, "session")),
    Credential.hash(code),
  ]);
  const token = CredentialSql.selectByHash(context.sql, session);
  if (token === undefined || !sessionStands(context, token.tokenId, now))
    throw refused();
  const kept = PortSql.insertCode(
    context.sql,
    hash,
    {
      ...at,
      tokenId: token.tokenId,
      state,
      path,
      expiresAt: now + Port.CODE_MS,
    },
    now,
  );
  if (!kept)
    throw new HttpError({
      status: 429,
      type: "too-many-codes",
      message: "Too many apps are being opened at once: try again in a minute",
    });
  return { code };
}

/** POST /ports/pass: a code used up, for a pass to the port it was minted for. `state` is the cookie's own. */
async function takePass(
  access: Account.ContextAccess,
  body: unknown,
  now: number,
): Promise<Port.Passed> {
  const { context } = access;
  const asked = recordOf(body);
  const at = atOf(asked);
  const pass = Port.mint("pass", context.entity.accountId);
  const [code, state, hash] = await Promise.all([
    Credential.hash(textOf(asked, "code")),
    Credential.hash(textOf(asked, "state")),
    Credential.hash(pass),
  ]);
  const row = PortSql.takeCode(context.sql, code);
  if (
    row === undefined ||
    row.expiresAt <= now ||
    row.agentId !== at.agentId ||
    row.port !== at.port ||
    row.state !== state ||
    !sessionStands(context, row.tokenId, now)
  )
    throw refused();
  const expiresAt = now + Port.PASS_MS;
  PortSql.insertPass(
    context.sql,
    hash,
    { ...at, tokenId: row.tokenId, expiresAt },
    now,
  );
  return { pass, path: row.path, expiresAt };
}

/** POST /ports/check: whether a pass to this port still stands, with the session it came from. 404 if not. */
async function check(
  access: Account.ContextAccess,
  body: unknown,
  now: number,
): Promise<void> {
  const asked = recordOf(body);
  const at = atOf(asked);
  const hash = await Credential.hash(textOf(asked, "pass"));
  const row = PortSql.selectPass(access.context.sql, hash);
  if (
    row === undefined ||
    row.expiresAt <= now ||
    row.agentId !== at.agentId ||
    row.port !== at.port ||
    !sessionStands(access.context, row.tokenId, now)
  )
    throw refused();
}

/**
 * POST /ports/grant, at the agent: a pass's person let into this port for the next minute. Its pass still
 * stands (their Account, 1), they may open the machine now (requireMachineOpenerFor: their standing in its
 * organization 1; whose login, only on a refusal, 1), and it's up in a container of githost's: 409
 * `not-running` otherwise, which only someone who may open it is told.
 */
async function grant(
  access: Account.ContextAccess,
  body: unknown,
): Promise<Port.Granted> {
  const { context } = access;
  const { env } = context;
  const asked = recordOf(body);
  const pass = textOf(asked, "pass");
  const by = Port.holderOf("pass", pass);
  const { port } = asked;
  if (typeof port !== "number" || !isPort(port))
    throw invalid("port: 1 to 65535");
  if (by === undefined) throw refused();
  const agentId = context.entity.accountId;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "port",
    aud: ["auth"],
    acting: { anonymous: true },
    rid: access.rid,
  });
  await PortClient.check(
    { AccountDomain: env.AccountDomain, token },
    { accountId: by },
    { pass, agentId, port },
  );
  const agent = await SessionOps.requireMachineOpenerFor(access, by);
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    (live.state !== "running" && live.state !== "asleep") ||
    Machine.onMachine(live.runner)
  )
    throw new HttpError({
      status: 409,
      type: "not-running",
      message: "Its machine isn't running",
    });
  const key = await importSigningKey(env.SERVICE_KEYS, {
    iss: "auth",
    ring: "service",
  });
  const runnerId = live.runner;
  const signed = await signPortGrant(
    key,
    { agentId, runnerId, by, port },
    Date.now(),
  );
  return { ...signed, runnerId };
}

export { check, grant, mintCode, takePass };

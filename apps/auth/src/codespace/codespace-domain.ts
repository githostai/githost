// The codespace aspect's HTTP handlers.
import {
  AGENT_SIZES,
  isAgentSize,
  type AgentSize,
} from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CodespaceActOps from "./codespace-act-ops.ts";
import * as CodespaceMakeOps from "./codespace-make-ops.ts";
import * as CodespaceOpenOps from "./codespace-open-ops.ts";
import * as CodespaceOpenedOps from "./codespace-opened-ops.ts";
import * as CodespaceSecretsOps from "./codespace-secrets-ops.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSaveOps from "./codespace-save-ops.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const MAX_LIMIT = 100;
/** Longest branch name, path in a repository and key a press sends. */
const MAX_REF = 255;
const MAX_PATH = 1_024;
const MAX_KEY = 100;
/** Most secrets a level keeps (repo's Codespaces.MAX_SECRETS), so most one start is given of one. */
const MAX_NAMES = 100;
const CONTROL = /\p{Cc}/u;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function parseQuery(url: URL): Codespace.Query {
  const get = (name: string) => url.searchParams.get(name) ?? undefined;
  const limit = Number(get("limit") ?? "30");
  if (!AccountOps.isId(limit) || limit > MAX_LIMIT)
    throw invalid("limit: 1 to " + String(MAX_LIMIT));
  const repo = get("repo");
  const repoId = repo === undefined ? null : Number(repo);
  if (repoId !== null && !AccountOps.isId(repoId))
    throw invalid("repo: a repository's id");
  const cursor = get("after");
  const after = cursor === undefined ? null : Codespace.parseCursor(cursor);
  if (after === undefined) throw invalid("after: a page's `next`");
  const waiting = get("waiting") === "1";
  // Each has an index of its own; together, one would read past rows without end.
  if (waiting && repoId !== null)
    throw invalid("waiting: not with repo; ask for one of them");
  return { repoId, waiting, after, limit };
}

/** GET /codespaces. */
function getCodespaces(access: Account.ContextAccess, url: URL): Response {
  return AccountOps.json(CodespaceOps.list(access, parseQuery(url)));
}

/** GET /codespaces/use?repo=. */
async function getUse(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  const repoId = Number(url.searchParams.get("repo") ?? "");
  if (!AccountOps.isId(repoId)) throw invalid("repo: a repository's id");
  return AccountOps.json(await CodespaceMakeOps.mayUse(access, repoId));
}

/** GET /codespaces/:name; ?internal=1 adds its tunnel tokens, for gh's `connection`. */
async function getCodespace(
  access: Account.ContextAccess,
  name: string,
  url: URL,
): Promise<Response> {
  if (url.searchParams.get("internal") === "1")
    return AccountOps.json(await CodespaceOpenOps.withTunnel(access, name));
  const c = CodespaceOps.requireOwn(access, name);
  const folders = CodespaceOps.folders(access.context, c.id);
  return AccountOps.json({ ...c, folders } satisfies Codespace.Val);
}

/** Longest tunnel token read: tunnel-token.ts's are shorter. */
const MAX_TUNNEL_TOKEN = 1_024;

/** POST /codespaces/tunnel {name, token, ports?}: api's Dev Tunnels management call on one. */
async function postTunnel(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const fields = await readFields(request);
  const { name, token } = fields;
  if (typeof name !== "string" || !Codespace.isName(name))
    throw invalid("name: a codespace's name");
  if (typeof token !== "string" || token.length > MAX_TUNNEL_TOKEN)
    throw invalid("token: a tunnel token");
  return AccountOps.json(
    await CodespaceOpenOps.tunnel(
      access.context,
      name,
      token,
      fields["ports"] === true,
    ),
  );
}

/** GET /codespaces/relay?name=: gh's relay WebSocket into one, on its `connect` token. */
async function getRelay(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const name = new URL(request.url).searchParams.get("name") ?? "";
  if (!Codespace.isName(name)) throw invalid("name: a codespace's name");
  return await CodespaceOpenOps.relay(access.context, name, request);
}

type Fields = Readonly<Record<string, unknown>>;

async function readFields(request: Request): Promise<Fields> {
  const body = await AccountOps.readJson(request);
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw invalid("The body is a JSON object");
  return body as Fields;
}

/** A whole number from `min` to `max`. */
function whole(fields: Fields, name: string, min: number, max: number): number {
  const value = fields[name];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw invalid(
      name + ": a whole number, " + String(min) + " to " + String(max),
    );
  return value;
}

function flag(fields: Fields, name: string): boolean {
  const value = fields[name];
  if (typeof value !== "boolean") throw invalid(name + ": true or false");
  return value;
}

/** Text of one line, 1 to `max` characters. */
function line(fields: Fields, name: string, max: number): string {
  const value = fields[name];
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text.length > max || CONTROL.test(text))
    throw invalid(name + ": one line, 1 to " + String(max) + " characters");
  return text;
}

const lineOrNull = (fields: Fields, name: string, max: number): string | null =>
  fields[name] === null || fields[name] === undefined
    ? null
    : line(fields, name, max);

const displayName = (fields: Fields): string =>
  line(fields, "displayName", Codespace.MAX_DISPLAY_NAME);

function size(fields: Fields): AgentSize {
  const value = fields["size"];
  if (!isAgentSize(value))
    throw invalid("size: one of " + AGENT_SIZES.join(", "));
  return value;
}

const idleMinutes = (fields: Fields): number =>
  whole(
    fields,
    "idleMinutes",
    Codespace.IDLE_MINUTES.min,
    Codespace.IDLE_MINUTES.max,
  );

const retentionMinutes = (fields: Fields): number =>
  whole(fields, "retentionMinutes", 0, Codespace.RETENTION_MINUTES.max);

function parseMake(fields: Fields): Codespace.Make {
  const repoId = fields["repoId"] ?? null;
  if (repoId !== null && !AccountOps.isId(repoId))
    throw invalid("repoId: a repository's id, or null for none");
  const ref = lineOrNull(fields, "ref", MAX_REF);
  const devcontainerPath = lineOrNull(fields, "devcontainerPath", MAX_PATH);
  const setup =
    fields["setup"] === "if-yours" ? "if-yours" : flag(fields, "setup");
  if (
    repoId === null &&
    (ref !== null || devcontainerPath !== null || setup !== false)
  )
    throw invalid("ref, devcontainerPath and setup: only with a repository");
  return {
    displayName: displayName(fields),
    count: whole(
      fields,
      "count",
      1,
      fields["numbered"] === false ? 1 : Codespace.MAX_AT_ONCE,
    ),
    ...(fields["numbered"] === false ? { numbered: false } : {}),
    repoId,
    ref,
    devcontainerPath,
    setup,
    size: size(fields),
    idleMinutes: idleMinutes(fields),
    retentionMinutes: retentionMinutes(fields),
    standingBy: flag(fields, "standingBy"),
    key: lineOrNull(fields, "key", MAX_KEY),
  };
}

/** POST /codespaces. */
async function postCodespaces(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = parseMake(await readFields(request));
  return AccountOps.json(await CodespaceMakeOps.make(access, body), 201);
}

/** PATCH /codespaces/:name: what's given changes. */
async function patchCodespace(
  access: Account.ContextAccess,
  name: string,
  request: Request,
): Promise<Response> {
  const fields = await readFields(request);
  return AccountOps.json(
    CodespaceActOps.change(access, name, {
      ...("displayName" in fields ? { displayName: displayName(fields) } : {}),
      ...("size" in fields ? { size: size(fields) } : {}),
      ...("idleMinutes" in fields ? { idleMinutes: idleMinutes(fields) } : {}),
      ...("retentionMinutes" in fields
        ? { retentionMinutes: retentionMinutes(fields) }
        : {}),
      ...("crashesSeen" in fields
        ? {
            crashesSeen: whole(
              fields,
              "crashesSeen",
              0,
              Number.MAX_SAFE_INTEGER,
            ),
          }
        : {}),
      evenIfDue: "evenIfDue" in fields && flag(fields, "evenIfDue"),
    }),
  );
}

function parseNames(fields: Fields): readonly string[] {
  const names = fields["names"];
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.length > Codespace.MAX_AT_ONCE ||
    !names.every((n) => typeof n === "string")
  )
    throw invalid(
      "names: 1 to " + String(Codespace.MAX_AT_ONCE) + " codespaces' names",
    );
  return names;
}

/** POST /codespaces/start {names, letGo?, evenIfLocked?, asBefore?}, /stop, /delete {names} and /standing {names, on, letGo?}. */
async function postAct(
  access: Account.ContextAccess,
  key:
    | "POST /codespaces/start"
    | "POST /codespaces/stop"
    | "POST /codespaces/delete"
    | "POST /codespaces/standing",
  request: Request,
): Promise<Response> {
  const fields = await readFields(request);
  const names = parseNames(fields);
  const letGo = "letGo" in fields && flag(fields, "letGo");
  switch (key) {
    case "POST /codespaces/start":
      return AccountOps.json(
        await CodespaceActOps.start(access, names, {
          letGo,
          evenIfLocked: fields["evenIfLocked"] === true,
          asBefore: fields["asBefore"] === true,
        }),
      );
    case "POST /codespaces/stop":
      return AccountOps.json(CodespaceActOps.stop(access, names));
    case "POST /codespaces/delete":
      return AccountOps.json(CodespaceActOps.remove(access, names));
    case "POST /codespaces/standing":
      return AccountOps.json(
        CodespaceActOps.stand(access, names, flag(fields, "on"), letGo),
      );
  }
}

/** POST /codespaces/told. */
async function postTold(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body: unknown = await AccountOps.readJson(request);
  const held = Inbound.isRunnerCodespaceHeldMessage(body);
  const unsaved = Inbound.isRunnerCodespaceUnsavedMessage(body);
  if (
    !(held || unsaved || Inbound.isRunnerCodespaceMessage(body)) ||
    body.ownerId !== access.context.entity.accountId
  )
    throw invalid("A codespace's change, for its own person");
  if (held) CodespaceActOps.toldHeld(access.context, body);
  else if (unsaved) await CodespaceActOps.toldUnsaved(access, body);
  else CodespaceActOps.told(access.context, body);
  return new Response(null, { status: 204 });
}

/** POST /codespaces/machine {codespace}. */
async function postMachine(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { codespace } = await machineBody(request);
  return AccountOps.json(
    await CodespaceOps.verifyMachine(access, codespace, Date.now()),
  );
}

/** What the engine asks about one codespace's machine: which, by its runner's id, and the rest as it came. */
async function machineBody(request: Request): Promise<{
  readonly codespace: string;
  readonly names: unknown;
  readonly agentId: unknown;
  readonly session: unknown;
}> {
  const body: unknown = Object(await AccountOps.readJson(request));
  const id: unknown = Reflect.get(Object(body), "codespace");
  if (typeof id !== "string" || id === "")
    throw invalid("codespace: one's runner id");
  const of = (key: string): unknown => Reflect.get(Object(body), key);
  return {
    codespace: id,
    names: of("names"),
    agentId: of("agentId"),
    session: of("session"),
  };
}

/** POST /codespaces/start-secrets {codespace}. */
async function postStartSecrets(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { codespace } = await machineBody(request);
  return AccountOps.json({
    start: await CodespaceSecretsOps.forStart(access, codespace),
  });
}

/** POST /codespaces/agent-secrets {codespace, agentId, session}. */
async function postAgentSecrets(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { codespace, agentId, session } = await machineBody(request);
  if (typeof agentId !== "number" || !Number.isSafeInteger(agentId))
    throw invalid("agentId: the agent's account");
  if (typeof session !== "string" || session === "")
    throw invalid("session: the agent's session there");
  return AccountOps.json({
    start: await CodespaceSecretsOps.forAgent(access, codespace, {
      agentId,
      session,
    }),
  });
}

/** POST /codespaces/org-secrets {codespace, names}. */
async function postOrgSecrets(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { codespace, names } = await machineBody(request);
  if (
    !Array.isArray(names) ||
    names.length > MAX_NAMES ||
    !names.every((n): n is string => typeof n === "string" && n !== "")
  )
    throw invalid("names: the secrets' names");
  return AccountOps.json({
    given: CodespaceSecretsOps.given(access, codespace, names),
  });
}

/** POST /codespaces/save. */
async function postSave(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const { codespace, agent } = (body ?? {}) as Record<string, unknown>;
  if (typeof codespace !== "string" || codespace === "")
    throw invalid("codespace: its id");
  if (typeof agent !== "string" || agent === "")
    throw invalid("agent: its login");
  return AccountOps.json(
    await CodespaceSaveOps.give(access, codespace, agent, Date.now()),
  );
}

/** GET /codespaces/held/:id. */
function getHeld(access: Account.ContextAccess, id: string): Response {
  return AccountOps.json(CodespaceOps.held(access, id));
}

/** POST /codespaces/owner-stop. */
function postOwnerStop(access: Account.ContextAccess): Response {
  return AccountOps.json(CodespaceActOps.ownerStop(access));
}

/** POST /codespaces/opened. */
async function postOpened(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await CodespaceOpenedOps.opened(access));
}

/** POST /codespaces/:id/look. */
async function postLook(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await CodespaceToldOps.look(access, id);
  return new Response(null, { status: 204 });
}

/** GET and PUT /codespaces/:name/machine/:op: its person in its machine. */
async function machineOp(
  access: Account.ContextAccess,
  name: string,
  op: string,
  request: Request,
): Promise<Response> {
  return await CodespaceOpenOps.open(access, name, op, request);
}

export {
  getCodespace as get,
  getCodespaces as list,
  getHeld as held,
  getRelay as relay,
  getUse as use,
  patchCodespace as patch,
  postAct as act,
  postCodespaces as make,
  postLook as look,
  machineOp as machine,
  postMachine,
  postOrgSecrets,
  postStartSecrets,
  postAgentSecrets,
  postOwnerStop as ownerStop,
  postOpened,
  postSave,
  postTold,
  postTunnel as tunnel,
};

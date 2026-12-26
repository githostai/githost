// A person in a codespace of their own (githost/program#474): a page's call into its machine, by its name.
// Only its person gets through; anyone else, whatever they are elsewhere, gets the one 404 a codespace that
// isn't there gets. Who is in it is the person's own seal, never what the request says: the queue is told
// them by name (`x-githost-by`), and refuses a seal that doesn't act for its person as well.
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import { committedAs, gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as OpenedWithOps from "../credential/opened-with-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import type * as Session from "../session/session.ts";
import * as ShellRelay from "../session/shell-relay.ts";
import * as TunnelToken from "../session/tunnel-token.ts";
import { signService } from "../sign.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as Codespace from "./codespace.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * What a page may ask of it: the door's ops. A stop goes through POST /codespaces/stop, so it's
 * recorded and its time kept is right; a tunnel comes by its own token.
 */
const REFUSED = new Set(["down", "tunnel"]);

/**
 * Who may be in a codespace of a person's own, by any way in (its page, its apps' ports): its person alone,
 * live, and a full credential of theirs or a front's for them; and not once their access to its repository
 * has ended, whoever pays for it, since its owner took the code back (program#474, 1296), nor while it's locked
 * (Codespace.shutBy), which they're told with where to start it: 409 `locked`. 404 to anyone else, as for one that
 * isn't there. Answers the codespace, and its person.
 */
function requireOpener(
  access: Account.ContextAccess,
  name: string,
): { readonly codespace: Codespace.Val; readonly person: Account.Val } {
  const codespace = CodespaceOps.requireOwn(access, name);
  const person = CodespaceOps.requireLivePerson(access.context);
  const shut = Codespace.closedBy(codespace);
  if (shut === "locked")
    throw new HttpError({
      status: 409,
      type: "locked",
      message:
        "This codespace stays stopped until you start it from its page: " +
        access.context.env.PUBLIC_ORIGIN +
        "/codespaces/" +
        codespace.name,
    });
  if (shut === "saving")
    throw new HttpError({
      status: 409,
      type: "not-running",
      message:
        "This codespace is asleep. Start it, and it opens once githost has finished saving a copy of its files.",
    });
  if (shut !== undefined) throw notFound();
  return { codespace, person };
}

/**
 * Whether codespace `id` is still its person's to be in, as requireOpener decides: it isn't deleted,
 * their access to its repository hasn't ended, it isn't locked, and their account hasn't ended.
 */
function stillOpens(context: Account.Context, id: string): boolean {
  const codespace = CodespaceSql.selectById(context.sql, id);
  return (
    codespace !== undefined &&
    Codespace.closedBy(codespace) === undefined &&
    CodespaceOps.livePerson(context) !== undefined
  );
}

/**
 * Codespace `name`, where it's still its person's to be in, as requireOpener decides, and `by` is that person:
 * for a call that carries their word some other way than their own credential (a port's pass, port-ops.ts
 * grant). Undefined otherwise, as for one that isn't there.
 */
function opensFor(
  context: Account.Context,
  name: string,
  by: number,
): Codespace.Val | undefined {
  if (by !== context.entity.accountId || !Codespace.isName(name))
    return undefined;
  const codespace = CodespaceSql.select(context.sql, name);
  return codespace !== undefined &&
    Codespace.closedBy(codespace) === undefined &&
    CodespaceOps.livePerson(context) !== undefined
    ? codespace
    : undefined;
}

/**
 * How the engine says nothing answers there: it's down, it never was up, so the engine doesn't know whose it is, or it
 * came up with nothing in it answering, which the engine ends ten minutes after its queue gave up on it.
 */
const NOTHING_THERE: ReadonlySet<unknown> = new Set([
  "not-running",
  "service-refused",
  "door-unanswered",
]);

/** Whether a call was answered by the engine for want of a machine, and not by what runs in one. */
async function nothingThere(answer: Response): Promise<boolean> {
  if (![403, 409, 503].includes(answer.status)) return false;
  const said: unknown = await answer
    .clone()
    .json()
    .catch(() => undefined);
  return (
    typeof said === "object" &&
    said !== null &&
    NOTHING_THERE.has(Reflect.get(said, "type"))
  );
}

/**
 * GET and PUT /codespaces/:name/machine/:op: carried through its queue (1),
 * the answer returned as it is. Every WebSocket (a shell, and what follows or watches it) is relayed
 * here, and ends with what opened it (OpenedWithOps.ofCall), or once it isn't theirs to be in
 * (stillOpens). A commit is its person's, whatever the page said of its author. 409 `didnt-start`, saying why, where
 * its last start failed and nothing answers there.
 */
async function open(
  access: Account.ContextAccess,
  name: string,
  op: string,
  request: Request,
): Promise<Response> {
  if (REFUSED.has(op)) throw notFound();
  const { codespace: c, person: p } = requireOpener(access, name);
  const { context } = access;
  // One request is over before anything could end it: only what stays open has an end to follow.
  const tokenId =
    request.headers.get("upgrade") === null
      ? null
      : OpenedWithOps.requireId(
          context,
          OpenedWithOps.ofCall(access, request),
          Date.now(),
        );
  const answer = await carry(
    context,
    c.id,
    p,
    tokenId,
    op,
    op === "commit"
      ? committedAs(
          gitIdentity(p.login, p.accountId, context.env.PUBLIC_ORIGIN),
          request,
        )
      : request,
  );
  // Nothing answers there because it couldn't start: its page says why (githost/githost#1082).
  if (
    c.state !== "Failed" ||
    c.stateWhy === null ||
    !(await nothingThere(answer))
  )
    return answer;
  await answer.body?.cancel();
  throw new HttpError({
    status: 409,
    type: "didnt-start",
    message: c.stateWhy,
  });
}

/**
 * One call into codespace `id`'s machine for its person `p`, who may be in it: through its queue (1), on
 * a seal for them, with a WebSocket relayed here until `tokenId`, what they opened it with, ends, or it
 * isn't theirs to be in (stillOpens). `tokenId` null: a call that opens none, whose answer is never one.
 * `protocol`: the subprotocol the 101 says, where the door doesn't say one.
 */
async function carry(
  context: Account.Context,
  id: string,
  p: Account.Val,
  tokenId: string | null,
  op: string,
  request: Request,
  protocol?: string,
): Promise<Response> {
  const person = p.accountId;
  const answer = await RunnerQueueClient.machine(
    {
      RunnerQueueDomain: context.env.RunnerQueueDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "machine",
        aud: ["repo"],
        acting: { for: person },
        rid: crypto.randomUUID(),
      }),
    },
    { runnerId: id },
    op,
    request,
    { person, zone: p.zone },
  );
  if (answer.status !== 101 || answer.webSocket === null) return answer;
  if (tokenId === null) throw ShellRelay.unasked(answer.webSocket);
  // All of it is in these rows, so what a request or a queued message ends closes it as that does. A token's own
  // end, by the clock, is seen as the queue asks each minute (relay-actor.ts), which calls nothing here.
  const here = (): ShellRelay.Answer => {
    if (!OpenedWithOps.stands(context, tokenId, Date.now()))
      return ShellRelay.CREDENTIAL_ENDED;
    return stillOpens(context, id) ? null : ShellRelay.NOT_YOURS;
  };
  return ShellRelay.relay(answer.webSocket, {
    storage: context.storage,
    here,
    away: null,
    ended: () => undefined,
    protocol: answer.headers.get("sec-websocket-protocol") ?? protocol,
  });
}

// ---- gh codespace ssh, cp and ports (program#394's tunnel, for a person's own codespace)

/**
 * Its tunnel tokens (tunnel-token.ts) for its person, who has just passed requireOpener (gh's
 * `?internal=true`): bound to this Account and this codespace, so no agent's machine opens with them, nor
 * another of theirs, and to the token they asked with, `openedWith`. Signed, not stored.
 */
async function tunnelTokens(
  context: Account.Context,
  c: Codespace.Val,
  person: number,
  openedWith: string,
): Promise<Session.CodespaceTunnel> {
  const now = Date.now();
  const mint = (purpose: TunnelToken.TunnelPurpose) =>
    TunnelToken.mintTunnelToken(
      context.env.SERVICE_KEYS,
      {
        purpose,
        accountId: person,
        codespace: c.id,
        by: person,
        openedWith,
      },
      now,
    );
  const [connect, ports] = await Promise.all([mint("connect"), mint("ports")]);
  return { connect: connect.token, ports: ports.token, expiresAt: connect.exp };
}

/** GET /codespaces/:name?internal=1: requireOpener's, with its tunnel tokens (gh's `connection`). */
async function withTunnel(
  access: Account.ContextAccess,
  name: string,
): Promise<Codespace.Val & { readonly tunnel: Session.CodespaceTunnel }> {
  const { codespace, person } = requireOpener(access, name);
  return {
    ...codespace,
    tunnel: await tunnelTokens(
      access.context,
      codespace,
      person.accountId,
      OpenedWithOps.requireToken(access),
    ),
  };
}

/**
 * The codespace `name` and its person, for a tunnel call whose only credential is `token`: a tunnel token
 * for `purpose` that this Account minted for this codespace and its own person, who may still be in it
 * (stillOpens), on a token of theirs that still stands. Answers that token's id too. 404 for anything wrong,
 * alike, as for one that isn't there.
 */
async function tunnelOpener(
  context: Account.Context,
  name: string,
  token: string,
  purpose: TunnelToken.TunnelPurpose,
): Promise<{
  readonly codespace: Codespace.Val;
  readonly person: Account.Val;
  readonly tokenId: string;
}> {
  const codespace = Codespace.isName(name)
    ? CodespaceSql.select(context.sql, name)
    : undefined;
  if (codespace === undefined) throw notFound();
  const now = Date.now();
  const opened = await TunnelToken.verifyTunnelToken(
    context.env.SERVICE_KEYS,
    token,
    { purpose, accountId: context.entity.accountId, codespace: codespace.id },
    now,
  );
  const person = CodespaceOps.livePerson(context);
  if (
    opened === undefined ||
    person === undefined ||
    opened.by !== person.accountId ||
    !OpenedWithOps.stands(context, opened.openedWith, now) ||
    Codespace.closedBy(codespace) !== undefined
  )
    throw notFound();
  return { codespace, person, tokenId: opened.openedWith };
}

/**
 * POST /codespaces/tunnel {name, token, ports}: a Dev Tunnels management call on it (api's `/tunnels/{id}`),
 * its `ports` token the only credential (tunnelOpener). With `ports`, what listens in its machine, from its
 * door through its queue (1); none while it isn't up.
 */
async function tunnel(
  context: Account.Context,
  name: string,
  token: string,
  ports: boolean,
): Promise<{
  readonly by: number;
  readonly ports: readonly Session.OpenPort[] | null;
}> {
  const { codespace, person } = await tunnelOpener(
    context,
    name,
    token,
    "ports",
  );
  if (!ports) return { by: person.accountId, ports: null };
  const res = await carry(
    context,
    codespace.id,
    person,
    null,
    "ports",
    new Request("https://account.local/machine/ports"),
  );
  return {
    by: person.accountId,
    ports: await SessionOps.portsAnswered(res, person.accountId),
  };
}

/**
 * GET /codespaces/relay?name=: `gh codespace ssh` and `cp`'s relay WebSocket into it, on its `connect`
 * token (`x-githost-tunnel`, tunnelOpener), carried to its door's `tunnel` (1) and relayed here until the
 * token gh used ends, or it isn't its person's to be in.
 */
async function relay(
  context: Account.Context,
  name: string,
  request: Request,
): Promise<Response> {
  const { codespace, person, tokenId } = await tunnelOpener(
    context,
    name,
    request.headers.get("x-githost-tunnel") ?? "",
    "connect",
  );
  return await carry(
    context,
    codespace.id,
    person,
    tokenId,
    "tunnel",
    // Its WebSocket's headers, without the query that named it here.
    new Request("https://account.local/machine/tunnel", {
      headers: request.headers,
    }),
    "tunnel-relay-client",
  );
}

export { open, opensFor, relay, requireOpener, stillOpens, tunnel, withTunnel };

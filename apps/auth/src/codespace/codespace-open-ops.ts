// A person in a codespace of their own (githost/program#474): a page's call into its machine, by its name.
// Only its person gets through; anyone else, whatever they are elsewhere, gets the one 404 a codespace that
// isn't there gets. Who is in it is the person's own seal, never what the request says: the queue is told
// them by name (`x-githost-by`), and refuses a seal that doesn't act for its person as well.
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import { committedAs, gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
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
 * has ended, whoever pays for it, since its owner took the code back (program#474, 1296). 404 to anyone
 * else, as for one that isn't there. Answers the codespace, and its person.
 */
function requireOpener(
  access: Account.ContextAccess,
  name: string,
): { readonly codespace: Codespace.Val; readonly person: Account.Val } {
  const codespace = CodespaceOps.requireOwn(access, name);
  const person = CodespaceOps.requireLivePerson(access.context);
  if (codespace.accessEndedAt !== null) throw notFound();
  return { codespace, person };
}

/**
 * Whether codespace `id` is still its person's to be in, as requireOpener decides: it isn't deleted,
 * their access to its repository hasn't ended, and their account hasn't.
 */
function stillOpens(context: Account.Context, id: string): boolean {
  return (
    CodespaceSql.selectById(context.sql, id)?.accessEndedAt === null &&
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
  return codespace?.accessEndedAt === null &&
    CodespaceOps.livePerson(context) !== undefined
    ? codespace
    : undefined;
}

/**
 * GET and PUT /codespaces/:name/machine/:op: carried through its queue (1),
 * the answer returned as it is. Every WebSocket (a shell, and what follows or watches it) is relayed
 * here, and ends once it isn't theirs to be in (stillOpens). A commit is its person's, whatever the
 * page said of its author.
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
    { runnerId: c.id },
    op,
    op === "commit"
      ? committedAs(
          gitIdentity(p.login, p.accountId, context.env.PUBLIC_ORIGIN),
          request,
        )
      : request,
    person,
  );
  if (answer.status !== 101 || answer.webSocket === null) return answer;
  return SessionOps.relayShell(
    answer.webSocket,
    () => Promise.resolve(stillOpens(context, c.id)),
    () => undefined,
    answer.headers.get("sec-websocket-protocol") ?? undefined,
  );
}

export { open, opensFor, requireOpener, stillOpens };

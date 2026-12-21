// A person in a codespace of their own (githost/program#474): a page's call into its machine, by its name.
// Only its person gets through; anyone else, whatever they are elsewhere, gets the one 404 a codespace that
// isn't there gets. Who is in it is the person's own seal, never what the request says: the queue is told
// them by name (`x-githost-by`), and refuses a seal that doesn't act for its person as well.
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as SessionOps from "../session/session-ops.ts";
import { signService } from "../sign.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * What a page may ask of it: the door's ops. A stop goes through POST /codespaces/stop, so it's
 * recorded and its time kept is right; a tunnel comes by its own token.
 */
const REFUSED = new Set(["down", "tunnel"]);

/**
 * GET /codespaces/:name/machine/:op, PUT /codespaces/:name/machine/file: carried through its queue (1),
 * the answer returned as it is. A shell's WebSocket is relayed here, and ends once it isn't theirs to be
 * in: the codespace deleted, or their account ended.
 */
async function open(
  access: Account.ContextAccess,
  name: string,
  op: string,
  request: Request,
): Promise<Response> {
  if (REFUSED.has(op)) throw notFound();
  const c = CodespaceOps.requireOwn(access, name);
  const { context } = access;
  const person = CodespaceOps.requireLivePerson(context).accountId;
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
    request,
    person,
  );
  if (op !== "shell" || answer.status !== 101 || answer.webSocket === null)
    return answer;
  const stillMay = (): Promise<boolean> =>
    Promise.resolve(
      CodespaceSql.selectById(context.sql, c.id) !== undefined &&
        CodespaceOps.livePerson(context) !== undefined,
    );
  return SessionOps.relayShell(answer.webSocket, stillMay, () => undefined);
}

export { open };

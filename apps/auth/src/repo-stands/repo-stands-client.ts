// Typed calls to the repo-stands aspect's route.
import type * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";

/** `POST /session/repo-stands`: a repository the agent has a role on was deleted or restored (auth `runner-queue/moved`). */
async function tell(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RepoStandsMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/repo-stands", {
    json: body,
  });
}

export { tell };

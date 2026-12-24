// The page aspect's typed client (backend-client): one function, one subrequest.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import { query } from "../client.ts";
import * as SessionClient from "../session/session-client.ts";
import type * as Page from "./page.ts";

/** `GET /page`: what an agent's page reads of its Account, each part answered or refused by itself. */
async function getPage(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: Page.Query,
): Promise<Page.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/page" +
      query({
        sessions: q.sessions,
        ledger: q.ledger,
        tokens: q.tokens ? 1 : null,
        spent_since: q.spentSince,
      }),
    null,
  );
  const page = await response.json<
    Omit<Page.View, "sessions"> & {
      readonly sessions: Page.Part<SessionClient.OlderList>;
    }
  >();
  return {
    ...page,
    sessions:
      "value" in page.sessions
        ? { value: SessionClient.listFrom(page.sessions.value) }
        : page.sessions,
  };
}

export { getPage };

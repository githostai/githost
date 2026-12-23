// The page aspect's typed client (backend-client): one function, one subrequest.
import type * as Account from "../account/account.ts";
import type { Older } from "@githost/lib/older";
import * as Client from "../client.ts";
import { query } from "../client.ts";
import * as GoalClient from "../goal/goal-client.ts";
import * as SessionClient from "../session/session-client.ts";
import type * as Session from "../session/session.ts";
import type * as Page from "./page.ts";

/** A page as an object on the version before answers it, for a few minutes after a deploy: its list is that version's. */
type OlderView = Omit<Page.View, "sessions"> & {
  readonly sessions: Page.Part<Older<Session.List, "offline">>;
};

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
  const page = await response.json<OlderView>();
  return {
    ...page,
    goal:
      "value" in page.goal
        ? { value: GoalClient.whole(page.goal.value) }
        : page.goal,
    sessions:
      "value" in page.sessions
        ? { value: SessionClient.wholeList(page.sessions.value) }
        : page.sessions,
  };
}

export { getPage };

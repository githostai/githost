// The page aspect's typed client (backend-client): one function, one subrequest.
import type { Older } from "@githost/lib/older";
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import { query } from "../client.ts";
import type * as Goal from "../goal/goal.ts";
import type * as Page from "./page.ts";

/** The page as an object that hasn't heard of `asked` and `askedBefore` answers it. */
type Before = Omit<Page.View, "goal"> & {
  readonly goal: Page.Part<Older<Goal.Read, "asked" | "askedBefore">>;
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
  const { goal, ...page } = await response.json<Before>();
  return {
    ...page,
    goal:
      "value" in goal
        ? {
            value: {
              ...goal.value,
              asked: goal.value.asked ?? null,
              askedBefore: goal.value.askedBefore ?? [],
            },
          }
        : goal,
  };
}

export { getPage };

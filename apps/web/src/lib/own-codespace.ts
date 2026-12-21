// The viewer's own codespace, for its page (pages/codespaces/[name].astro). auth answers 404 to anyone but its
// person, admins and the organization's owners included, so the page is a 404 to them too.
//
// Bounds, in subrequests: 1.
import type * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "./services/request";

/** The viewer's codespace `name`, or undefined when it isn't theirs or isn't there. */
export async function ownCodespace(
  s: Services,
  name: string,
): Promise<Codespace.Val | undefined> {
  const person = s.viewerId;
  if (person === null) return undefined;
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth codespace");
      return await CodespaceClient.get(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: person },
        name,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

// What a caller may be told of a repository that doesn't answer (githost#787). A private one reads as missing to
// whoever can't read it, so "it isn't answering" would tell a stranger it's there. The repository can't say
// who reads it now, so its owner's Tenant is asked, which holds the same roles.
import { failureLine } from "@githost/lib/failure-line";
import { UNANSWERED } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";

/** How long the Tenant has to say it: it's asked while somebody waits for an error. */
const KNOWN_WITHIN_MS = 3_000;

/** Seconds a caller is told to wait before asking again. */
const RETRY_S = 60;

type Access = Parameters<typeof TenantClient.standingWith>[0];

/** Whether an unanswered call was to a repository itself, not to an account or an organization. */
const byRepo = (error: HttpError): boolean =>
  !(error.cause instanceof Error) ||
  /\bhttps:\/\/repo[./]/.test(error.cause.message);

/** `reader`: they may know. `hidden`: to them it's not there. `unsure`: its owner's Tenant doesn't answer either. */
type Silent = "reader" | "hidden" | "unsure";

/** What the caller, by their own seal in `tenant`, may know of repository `id` of `ownerId`. One subrequest. */
async function silentTo(
  tenant: Access,
  repo: { readonly id: number; readonly ownerId: number },
): Promise<Silent> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Silent>((r) => {
    timer = setTimeout(() => r("unsure"), KNOWN_WITHIN_MS);
  });
  const asked = TenantClient.standingWith(tenant, { tenantId: repo.ownerId }, [
    repo.id,
  ]).then(
    (s): Silent => (s.readable.includes(repo.id) ? "reader" : "hidden"),
    (error: unknown): Silent => {
      console.error(
        failureLine(
          "silent: its owner's Tenant didn't say who reads it",
          error,
        ),
      );
      return "unsure";
    },
  );
  try {
    return await Promise.race([asked, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The words for one that isn't answering. `full` names it, for a reader. `wrote`: it was asked to change something. */
function silentWords(full: string | undefined, wrote: boolean): string {
  const said =
    full === undefined
      ? UNANSWERED
      : `${full} isn't answering just now. What's stored is safe. Try again in a minute.`;
  return wrote
    ? said +
        " This may have gone through all the same: look before you send it again."
    : said;
}

/** The same as an error. */
const silentError = (full: string | undefined, wrote: boolean): HttpError =>
  new HttpError({
    status: 503,
    type: "unavailable",
    message: silentWords(full, wrote),
    retryAfter: RETRY_S,
  });

export type { Silent };
export { byRepo, silentError, silentTo, silentWords };

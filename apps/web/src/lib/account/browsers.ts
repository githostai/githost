// The browsers the viewer is signed in on (githost#762), on auth's web sessions at their own Account,
// and signing one out. Bounds, in subrequests: one each.
import type * as Credential from "@githost/auth/credential";
import * as CredentialClient from "@githost/auth/credential-client";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { keyAt, keyLinks, type KeyAt } from "../paging";
import { viewerRef } from "./read";

export type Browser = Credential.WebSession;

/** What Settings › Sign-in methods shows of them. */
export interface Browsers {
  /** Those they signed in to: this browser first, then the last used. */
  readonly signedIn: readonly Browser[];
  /** Those their tokens opened, a page: the tokens, or one token's browsers. */
  readonly opened: Credential.WebSessionList["opened"];
}

/** The list's own page parameters, `openedafter` and `openedtrail`. */
const LIST = "opened";
/** A token's id, after which the tokens go on; one token's browsers go on after a time and an id. */
const TOKEN = /^[0-9a-f-]{36}$/;
const BROWSER = /^\d{1,15}\.[0-9a-f-]{36}$/;

/** The token whose browsers `url` asks for; null for the tokens. */
export function browsersBy(url: URL): string | null {
  const by = url.searchParams.get("by");
  return by !== null && TOKEN.test(by) ? by : null;
}

/** The page `url` asks for, of the tokens or of one's browsers. */
export function browsersPage(url: URL): KeyAt {
  const key = browsersBy(url) === null ? TOKEN : BROWSER;
  return keyAt(url, (k) => key.test(k), LIST);
}

export const browsersLinks = (url: URL, at: KeyAt, next: string | null) =>
  keyLinks(url, at, next, LIST);

/** The viewer's browsers, `session` the cookie of the one asking; null when they couldn't be read. */
export async function browsersOf(
  s: Services,
  session: string | null,
  by: string | null,
  at: KeyAt,
): Promise<Browsers | null> {
  const ref = viewerRef(s);
  const { AccountDomain } = await s.env();
  try {
    const list = await s.withSeal((on) => {
      s.budget.spend("auth web sessions");
      return CredentialClient.listWebSessions(
        { AccountDomain, token: on ?? undefined },
        ref,
        session,
        by,
        at.after,
      );
    });
    return {
      ...list,
      signedIn: list.signedIn.toSorted((a, b) =>
        a.current === b.current
          ? b.lastUsedAt - a.lastUsedAt
          : a.current
            ? -1
            : 1,
      ),
    };
  } catch (e) {
    // The rest of the page still links and unlinks, and signs out everywhere.
    if (e instanceof HttpError) return null;
    throw e;
  }
}

/** Sign one of the viewer's browsers out; false when it was signed out already. */
export async function signOutBrowser(
  s: Services,
  id: string,
): Promise<boolean> {
  const ref = viewerRef(s);
  const { AccountDomain } = await s.env();
  try {
    await s.withSeal((on) => {
      s.budget.spend("auth end web session");
      return CredentialClient.endWebSession(
        { AccountDomain, token: on ?? undefined },
        ref,
        id,
      );
    });
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

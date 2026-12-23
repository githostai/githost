// Whether a commit's author is the account that pushed it: then githost knows who wrote it as well as it
// knows anything, and the commit's page says "Authored by" outright. Anywhere else the author is only what
// the commit says, and the page says so.
import { emailLogin } from "@githost/directory/people";
import { isAgentId } from "@githost/directory/read";

/**
 * Whether `email`, a commit's author's, is githost's own address for `pusher` (a login, or an agent's
 * `owner/name`). A name alone never says so: anybody can write any name. Nor does an address from
 * elsewhere, which githost can't tie to an account.
 */
export function ownCommit(
  email: string,
  pusher: string,
  origin: string,
): boolean {
  const named = emailLogin(email, origin);
  if (named === undefined) return false;
  const agent = pusher.includes("/");
  // `ada.runs` may be a person or ada's agent: an id in the address says which.
  if (named.id !== undefined && isAgentId(named.id) !== agent) return false;
  // githost writes an agent's `/` as `.` in an address.
  const login = pusher.toLowerCase();
  return named.login === login || named.login === login.replace("/", ".");
}

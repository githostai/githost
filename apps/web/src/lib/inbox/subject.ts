// What a thread's subject is, from its type and URL alone, so the notifications page and its links
// agree, and a test can run it without the rest of the inbox.

/**
 * The act a notice about an agent asks, named by the page it opens: githost says it in the link it
 * gives (apps/auth telling-ops `failure`), so the line can offer it as a button (program#393). A
 * Claude login to sign in again, an agent to start again or to fund, or only the page to do it on;
 * undefined for anything else.
 */
export function askOf(subject: {
  readonly type: string;
  readonly html_url: string;
}): string | undefined {
  if (subject.type !== "AccountNotice" && subject.type !== "Incident")
    return undefined;
  const url = new URL(subject.html_url, "https://githost.invalid");
  // Work a retired agent left, now the reader's (apps/auth tree-ops OPEN_WORK).
  if (url.pathname === "/search")
    return url.searchParams.get("q")?.includes("assignee:") === true
      ? "See its open work"
      : "See your open work";
  if (url.pathname === "/settings/runners") return "Sign it in again";
  if (url.pathname === "/settings/codespaces") return "Set it again";
  // The month's limit on cloud machines, on the page that has it (apps/auth notice-ops usage).
  if (url.pathname.endsWith("/settings/billing") && url.hash === "#machines")
    return "See the limit";
  const number = /^\/[^/]+\/[^/]+\/(?:issues|pull)\/(\d+)$/.exec(
    url.pathname,
  )?.[1];
  if (number !== undefined) return `Open #${number}`;
  if (!url.pathname.startsWith("/agents/")) return undefined;
  if (url.searchParams.has("fund")) return "Fund";
  // An organization's agents wait for a way to use Claude, which its owners can give them (waiting-start-line-ops).
  if (url.searchParams.has("ways")) return "Set one up";
  if (url.searchParams.has("start")) return "Start it again";
  if (url.searchParams.get("tab") === "sessions")
    return `${url.pathname.split("/").at(-1) ?? ""}'s page`;
  return undefined;
}

/** The agent an account's notice is about, by login, lowercase, from the page it opens; undefined for any other. */
export function agentOf(subject: {
  readonly type: string;
  readonly html_url: string;
}): string | undefined {
  if (subject.type !== "AccountNotice" && subject.type !== "Incident")
    return undefined;
  const { pathname } = new URL(subject.html_url, "https://githost.invalid");
  return /^\/agents\/([^/]+\/[^/]+)$/.exec(pathname)?.[1]?.toLowerCase();
}

/** A page on this host from a full URL: its path and fragment, so it opens here whatever the origin. */
export const localOf = (url: string): string =>
  url.startsWith("http")
    ? new URL(url).pathname + new URL(url).search + new URL(url).hash
    : url;

/**
 * Whether an account's notice is news of an organization's people, such as an agent of the reader's made a member: the
 * page it opens says so. Nothing went wrong and nothing is asked, unlike the rest, so it isn't marked as a warning.
 */
export const isPeopleNews = (subject: {
  readonly type: string;
  readonly html_url: string;
}): boolean =>
  subject.type === "AccountNotice" &&
  /^\/orgs\/[^/]+\/people$/.test(
    new URL(subject.html_url, "https://githost.invalid").pathname,
  );

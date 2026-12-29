// What a thread's subject is, from its type and URL alone, so the notifications page and its links
// agree, and a test can run it without the rest of the inbox.

import { goalInMessage } from "@githost/lib/inbound";
import {
  goalWords,
  onlyRef,
  type RefsNow,
  type StatusRef,
} from "../status-refs.ts";

/** The issue that's all the goal in a message's title is, "scout says its goal is done: harbor/tides#12"; null for any other. */
export function goalRef(title: string): StatusRef | null {
  const goal = goalInMessage(title);
  return goal === null ? null : onlyRef(goal);
}

/** Such a title with the issue's own in place of its name, where the reader may see it. */
export function goalTitled(title: string, links: RefsNow): string {
  const goal = goalInMessage(title);
  return goal === null || goal === ""
    ? title
    : title.slice(0, -goal.length) + goalWords(goal, links);
}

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
  // A mirror whose pushes don't go (apps/repo mirror-ops tellStopped).
  if (/^\/[^/]+\/[^/]+\/settings\/mirror$/.test(url.pathname))
    return "See the mirror";
  // A project copied from GitHub that's done, or stopped (apps/repo github-import-ops tellEnded).
  if (COPY.test(url.pathname)) return "See the copy";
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

/**
 * The agent whose question or step a line of the Inbox still asks its reader about, by login, lowercase: the line says
 * which, so the agent's own row, that a question is open in its session, says it a second time (githost#1004).
 */
export const askingIn = (t: {
  readonly asks: string | null;
  readonly subject: { readonly type: string };
  readonly actor: { readonly login: string } | null;
}): string | undefined =>
  t.subject.type === "PermissionAsk" && t.asks === "permission"
    ? t.actor?.login.toLowerCase()
    : undefined;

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

/** The page of a repository's copy from GitHub, as a notice links to it. */
const COPY = /^\/(?:repos\/\d+|[^/]+\/[^/]+)\/import$/;

/** Whether an account's notice says that a copy from GitHub came to its end: news, and not a warning as one that stopped is. */
export const isCopyDone = (subject: {
  readonly type: string;
  readonly title: string;
  readonly html_url: string;
}): boolean =>
  subject.type === "AccountNotice" &&
  COPY.test(new URL(subject.html_url, "https://githost.invalid").pathname) &&
  / from GitHub is done\./.test(subject.title);

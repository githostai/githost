// The viewer's Inbox as the notification pages read and act on it: @githost/rest's notifications
// (GitHub's thread shape, the one the pages render) over repo's Inbox, each call carrying the seal
// withSeal holds, so a stale grant re-makes it with the fresh one. The feed's read marker and a
// message's reply are the Inbox's own calls.
//
// Bounds, in subrequests: threads 2 (the Inbox's threads, the directory batch of their names), or 4
// for one repository's (the directory's name lookup and the Repo object's view first); thread 2;
// read, done and mark 1; mute 2; read all 1, or 3 for one repository's; reply 2 (the directory's
// name lookup, the Inbox's message); your replies to an agent 2 (the directory's name lookup, the
// agent's timeline at its home).

import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import { waitWords } from "@githost/lib/causes";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error";
import * as InboxClient from "@githost/repo/inbox";
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import * as Notifications from "@githost/rest/notifications";
import {
  commitPath,
  issuePath,
  pullPath,
  releasePath,
  repoPath,
  runPath,
} from "../format";
import { localOf } from "./subject.ts";
import { toAnswer } from "../answering";
import { actorWaits } from "../ready";
import { people } from "../repo/collab";
import { readyFor, isYours } from "../ready-list";
import { readReviews, repoNames } from "../reviews/read";
import { onTenant } from "../account/on-tenant";

import type { Services } from "../services/request";

export type Thread = Notifications.NotificationThread;

/** The subject's number, from its URL (…/pulls/7, …/issues/7); null when it has none. */
export const numberOf = (t: Thread): string | null =>
  t.subject.url === null
    ? null
    : (/\/(?:pulls|issues)\/(\d+)$/.exec(t.subject.url)?.[1] ?? null);

/** The UI names acceptance repositories by their bare name (lib/format.ts). */
const handleOf = (full: string): string =>
  full.startsWith("acceptance/") ? full.slice("acceptance/".length) : full;

/**
 * The page of what a hook's notice is about, from its URL: whatever set the hook off. Null: nothing
 * with a page of its own (a fork, a branch deleted).
 */
function hookPage(repo: string, url: string): string | null {
  // A file's page, or the repository's mods page, which says how each start stands now.
  if (/\/blob\?[^/]+$/.test(url) || /\/mods$/.test(url)) return localOf(url);
  const [, kind, id] =
    /\/(pulls|issues|commits|actions\/runs|releases\/tags)\/([^?#]+)$/.exec(
      url,
    ) ?? [];
  if (kind === undefined || id === undefined) return null;
  switch (kind) {
    case "pulls":
      return pullPath(repo, id);
    case "issues":
      return issuePath(repo, id);
    case "commits":
      return commitPath(repo, id);
    case "actions/runs":
      return runPath(repo, id);
    default:
      return releasePath(repo, id.split("/").map(decodeURIComponent).join("/"));
  }
}

/** The page a thread with a repository opens: its pull, its issue, or else its repository's. */
export function pageOf(
  t: Thread & { repository: NonNullable<Thread["repository"]> },
): string {
  const r = handleOf(t.repository.full_name);
  const n = numberOf(t);
  if (n !== null && t.subject.type === "PullRequest") return pullPath(r, n);
  if (n !== null && t.subject.type === "Issue") return issuePath(r, n);
  // What GitHub's API has no resource for, a run or a file, has only its page's address.
  if (t.subject.type === "Hook")
    return hookPage(r, t.subject.url ?? t.subject.html_url) ?? repoPath(r);
  // A build's thread has no API url, as GitHub sends a CheckSuite's: its run's page, ours.
  if (t.subject.type === "CheckSuite") return localOf(t.subject.html_url);
  if (t.subject.type === "Release") return localOf(t.subject.html_url);
  // An agent's ask for a key opens on its own page, where it's given or declined.
  if (t.subject.type === "KeyAsk") return localOf(t.subject.html_url);
  // One about something in a repository, such as an issue whose agent wasn't started, names its page.
  if (t.subject.type === "AccountNotice") return localOf(t.subject.html_url);
  // A computer's question about its transcripts opens on the computer's own page, where it's answered.
  if (t.subject.type === "TranscriptAsk") return localOf(t.subject.html_url);
  // An agent's step is allowed or not on the agent's own page.
  if (t.subject.type === "PermissionAsk") return localOf(t.subject.html_url);
  // GitHub's URL for accepting or declining (lib/format.ts has the page's address).
  if (t.subject.type === "RepositoryInvitation")
    return `${repoPath(r)}/invitations`;
  return repoPath(r);
}

/**
 * The one act a thread asks, as the page it opens (program#393, journey 5): a mention opens the comment that names
 * the reader; a message, its own page, where it's answered; anything else, its subject's page. A review requested opens
 * the conversation, not the code: what the change is for is there, and what its author answered (githost#157).
 */
export function actOf(t: Thread): string {
  if (t.repository === null)
    return t.subject.type === "Message"
      ? `/notifications/${encodeURIComponent(t.id)}`
      : localOf(t.subject.html_url);
  const page = pageOf({ ...t, repository: t.repository });
  if (t.reason === "mention" || t.reason === "team_mention") {
    const named = t.said?.find((w) => w.mentions_you);
    // Where its sender still waits for the reader, they come to answer (githost#1089).
    if (named !== undefined)
      return actorWaits(t) ? toAnswer(localOf(named.url)) : localOf(named.url);
  }
  return page;
}

/** A Markdown line as plain words: list markers, emphasis and code ticks dropped. */
function plain(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=$|[^\w*])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

/** Markdown as words for one line: plain()'s pass, then what a cut line leaves unpaired. */
export const asWords = (md: string): string =>
  plain(md).replace(/\*\*|__|`/g, "");

/**
 * A message's words without its sender's name at the start ("keys-lead: the carry-across…" from
 * keys-lead), since the name is beside them; they go on with a capital.
 */
export function unsigned(text: string, login: string | undefined): string {
  const name = login?.split("/").at(-1) ?? "";
  if (name === "" || !text.toLowerCase().startsWith(name.toLowerCase()))
    return text;
  const sep = /^\s*[,:]\s*/.exec(text.slice(name.length));
  if (sep === null) return text;
  const words = text.slice(name.length + sep[0].length);
  return words === "" ? text : words.charAt(0).toUpperCase() + words.slice(1);
}

/** The most threads one read lists (GitHub's default page of notifications). */
export const THREADS_LISTED = Notifications.NOTIFICATIONS_LIMIT;

/**
 * `call` against the viewer's Inbox with their seal, counted as `what` on the page's budget: the
 * Inbox's own calls (watches, marks, messages), as onRepo (lib/repo/collab.ts) is repo's. A grant
 * refusal re-makes it with a fresh seal (services.withSeal), counted again.
 */
export async function onInbox<T>(
  s: Services,
  what: string,
  call: (access: InboxClient.DomainAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return call({ InboxDomain: e.InboxDomain, token: on ?? undefined });
  });
}

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
function split(handle: string): { owner: string; name: string } {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/** A thread id from a path or a form; 404 for one that can't be (no call made). */
function threadId(id: string): number {
  const n = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(n) || n <= 0)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return n;
}

export interface ThreadsQuery {
  readonly all: boolean;
  readonly participating: boolean;
  /** One repository's threads (`owner/name`), or every thread. */
  readonly repo: string | null;
  /** Only what's ready for the viewer and their account's notices, messages aside. */
  readonly ready?: boolean | undefined;
  readonly cursor: string | undefined;
  readonly limit: number;
}

/** A page of the viewer's threads, newest first, and the cursor of the next. */
export async function threads(
  s: Services,
  q: ThreadsQuery,
): Promise<{
  items: readonly Thread[];
  next: string | null;
  /** What the viewer's token or grant holds back from the list; absent when nothing is. */
  withheld?: readonly string[] | undefined;
}> {
  const query: Notifications.NotificationsQuery = {
    all: q.all,
    participating: q.participating,
    ready: q.ready,
    cursor: q.cursor,
    limit: q.limit,
  };
  return s.withSeal(async (on) => {
    const deps = await s.rest(on);
    if (q.repo === null) {
      s.budget.spend("inbox threads");
      s.budget.spend("directory names");
      // Every thread: the messages and account notices beside the repositories' (GitHub's list
      // has only the repositories').
      return Notifications.listInboxThreads(deps, query);
    }
    const { owner, name } = split(q.repo);
    s.budget.spend("directory repo by name");
    s.budget.spend("repo view");
    s.budget.spend("inbox threads");
    s.budget.spend("directory names");
    return Notifications.repoNotifications(deps, owner, name, query);
  });
}

/**
 * Which of `ids` (the first MAX_READABLE) are archived: 1 call, none for none. One that couldn't be read isn't
 * in it, so what waits there still shows.
 */
export async function archivedAmong(
  s: Services,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  const asked = [...new Set(ids)].slice(0, ReadsClient.MAX_READABLE);
  if (asked.length === 0) return new Set();
  const { found } = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads readable");
    return ReadsClient.readable(reads, { names: [], ids: asked });
  });
  return new Set(
    found.flatMap((f) => (f.repo.archived ? [f.repo.repoId] : [])),
  );
}

/** One thread; 404 when the Inbox hasn't it. */
export function thread(s: Services, id: string): Promise<Thread> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread");
    s.budget.spend("directory names");
    return Notifications.getThread(await s.rest(on), n);
  });
}

/** Mark one thread read. */
export function markRead(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread read");
    return Notifications.markThreadRead(await s.rest(on), n);
  });
}

/** Keep one thread for later: unread again. */
export function markUnread(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread unread");
    return Notifications.markThreadUnread(await s.rest(on), n);
  });
}

/** Done with one thread: it leaves the inbox until something new happens. */
export function markDone(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  return s.withSeal(async (on) => {
    s.budget.spend("inbox thread done");
    return Notifications.markThreadDone(await s.rest(on), n);
  });
}

/** Mute one thread (labeled with its subject's title). */
export async function mute(s: Services, id: string): Promise<void> {
  const n = threadId(id);
  await s.withSeal(async (on) => {
    s.budget.spend("inbox thread");
    s.budget.spend("inbox mute");
    return Notifications.setThreadSubscription(await s.rest(on), n, true);
  });
}

/** Mark everything read, or everything in one repository (`owner/name`). When, which undoes it (undoMarkAllRead). */
export function markAllRead(
  s: Services,
  repo: string | null,
): Promise<{ readonly at: number }> {
  return s.withSeal(async (on) => {
    const deps = await s.rest(on);
    if (repo === null) {
      s.budget.spend("inbox read all");
      return Notifications.markAllRead(deps, {});
    }
    const { owner, name } = split(repo);
    s.budget.spend("directory repo by name");
    s.budget.spend("repo view");
    s.budget.spend("inbox read all");
    return Notifications.markRepoRead(deps, owner, name, {});
  });
}

/** Undo the last markAllRead, by when it answered. */
export function undoMarkAllRead(s: Services, at: number): Promise<void> {
  return s.withSeal(async (on) => {
    s.budget.spend("inbox undo read all");
    return Notifications.undoMarkAllRead(await s.rest(on), at);
  });
}

/** Who a message came from, as its thread names them: an agent carries its owner's login. */
export interface Sender {
  /** A person's login, or an agent's whole `owner/name`, as a thread's actor names it. */
  readonly login: string;
}

/**
 * Send `text` to `to` as a message to their Inbox. 404 when the directory hasn't the name (an
 * account gone); the Inbox refuses someone the viewer may not message, and passes a retired agent's on.
 * Why it won't be taken up now, as words after the agent's name, where the viewer's words would start
 * it and it won't (githost#200); undefined otherwise. 409 (ApiError) where an earlier try with `sentId` arrived in
 * other words: these didn't go.
 */
export async function message(
  s: Services,
  to: Sender,
  text: string,
  /**
   * What the page it's written on shows of what `to` had sent the viewer: all of it, by when the page
   * was drawn (`shownAt`), or one message, by its id (`answers`). That much is read (githost#730).
   */
  seen: {
    readonly shownAt?: number | undefined;
    readonly answers?: string | undefined;
  } = {},
  /** Its box's id (lib/sent.ts): sent again with it, the message arrives once. */
  sentId?: string,
): Promise<string | undefined> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  const accountId = to.login.includes("/")
    ? (await agentsByLogins(dir, [to.login], "retired-too")).get(
        to.login.toLowerCase(),
      )?.id
    : (await accountByLogin(dir, to.login))?.id;
  if (accountId === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const sent = await onInbox(s, "inbox message", (a) =>
    InboxClient.message(
      a,
      { accountId },
      { text, repoId: null, ...seen, sentId },
    ),
  );
  if (sent.sentBefore?.same === false) {
    s.sendSaid = "spent";
    throw new ApiError(
      409,
      "This was already sent, in the words it had before you changed them. Send it again to send these as well.",
    );
  }
  return sent.waits === undefined
    ? undefined
    : waitWords(sent.waits, sent.waitsOn);
}

/** A pull request your agent has waiting on you, which no notification says: Notifications' line for it. */
export interface Waiting {
  readonly kind: "review" | "merge";
  readonly since: number;
  readonly title: string;
  readonly repo: string;
  readonly number: number;
  readonly author: string;
  readonly href: string;
}

/** What waitingOnYou read: its lines, and whether the read stopped at its size (so there may be more). */
export interface WaitingRead {
  readonly items: readonly Waiting[];
  readonly full: boolean;
}

/** The open pull requests read for those your agents have waiting on you, newest change first. */
const WAITING_READ = 30;

/**
 * The pull requests ready for the viewer to review or merge by lib/ready-list.ts's rule, from the
 * review index (1), with their authors' and repositories' names (2): Notifications lists them beside
 * its threads, so its Ready for you and Home's agree. `owners`: the viewer's login and their
 * organizations', lowercase, whose agents are theirs (isYours). Null where the index couldn't be read.
 */
export async function waitingOnYou(
  s: Services,
  owners: ReadonlySet<string>,
): Promise<WaitingRead | null> {
  const viewer = s.viewerId;
  if (viewer === null) return { items: [], full: false };
  const open = await readReviews(s, {
    filter: "all",
    state: "open",
    kind: "pull",
    repoId: null,
    q: null,
    cursor: null,
    limit: WAITING_READ,
    sort: "updated",
  }).catch(() => null);
  if (open === null) return null;
  const entries = open.reviews.filter((e) => e.queue === null);
  const [who, repo] = await Promise.all([
    people(s, [...new Set(entries.map((e) => e.authorId))]),
    repoNames(
      s,
      entries.map((e) => e.repoId),
    ),
  ]);
  const answersFor = new Set(
    entries
      .map((e) => e.authorId)
      .filter((id) => isYours(who(id).agent_owner?.login, owners)),
  );
  const items = entries.flatMap((e): Waiting[] => {
    const kind = readyFor(e, viewer, answersFor);
    const name = repo(e.repoId);
    if (kind === null || name === undefined) return [];
    return [
      {
        kind,
        since: e.waitingSince ?? e.updatedAt,
        title: e.title,
        repo: name,
        number: e.number,
        author: who(e.authorId).login,
        href: pullPath(name, e.number),
      },
    ];
  });
  return {
    items,
    full:
      open.reviews.length >= WAITING_READ ||
      open.cursor !== null ||
      open.heldTo !== undefined,
  };
}

/** One reply of the viewer's to an agent: what they wrote, and when. */
export interface Reply {
  readonly id: string;
  readonly text: string;
  readonly at: number;
}

/** The most of the viewer's conversation with an agent one read takes, newest first. */
const REPLIES_READ = 30;

/**
 * What the viewer sent `agent` since `since` (ms), oldest first: the agent's own timeline keeps every
 * message to and from it, and its home lets the other end read their conversation (`with`). Null where
 * it couldn't be read; empty where there's none. A reply sent a moment ago may not be there yet: the
 * Inbox carries it to the timeline after it's taken.
 */
export async function repliesTo(
  s: Services,
  agent: string,
  since: number,
): Promise<readonly Reply[] | null> {
  const viewer = s.viewerId;
  if (viewer === null) return [];
  s.budget.spend("directory agents by login");
  const found = (
    await agentsByLogins(await s.directory(), [agent], "retired-too")
  ).get(agent.toLowerCase());
  if (found === undefined) return [];
  const page = await onTenant(s, "tenant agent conversation", (a) =>
    Tenant.agentTimeline(
      a,
      { tenantId: found.ownerId },
      {
        accountId: found.id,
        with: viewer,
        kinds: ["message"],
        steering: false,
        before: null,
        limit: REPLIES_READ,
      },
    ),
  );
  if (page === null) return null;
  return page.events
    .flatMap((e) =>
      e.kind === "message" && e.fromId === viewer && e.at >= since
        ? [{ id: e.id, text: e.text, at: e.at }]
        : [],
    )
    .toReversed();
}

/**
 * A look at Home: where "since" counts from, the start of the visit before this one (the Inbox's
 * POST /visit, githost#157), so it holds still while they look around, on every device, with nothing
 * to press. Undefined on a first visit, and for a stranger, with no call.
 */
export async function visitSince(s: Services): Promise<number | undefined> {
  const accountId = s.viewerId;
  if (accountId === null) return undefined;
  const e = await s.env();
  const answer = await s.withSeal((on) => {
    s.budget.spend("inbox visit");
    return InboxClient.visit(
      { InboxDomain: e.InboxDomain, token: on ?? undefined },
      { accountId },
    );
  });
  return answer.since ?? undefined;
}

/**
 * Move the viewer's read marker for `thing` (a page, as "record:<repoId>/<project>") to `at`, the
 * newest change they were shown, answering where it stood (ms), or null when never set. It never
 * moves back. One call; none for a stranger.
 */
export async function markSeen(
  s: Services,
  thing: string,
  at: number,
): Promise<number | null> {
  const accountId = s.viewerId;
  if (accountId === null) return null;
  const answer = await onInbox(s, "inbox mark", (a) =>
    InboxClient.mark(a, { accountId }, thing, { at }),
  );
  return answer.previous;
}

/** The read marker of an issue's or a pull request's conversation: by ids, so a rename keeps everybody's place. */
const placeIn = (repoId: number, number: number): string =>
  `read:${String(repoId)}/${String(number)}`;

/**
 * How far the viewer got in a conversation the last time (ms), or undefined: never there, signed out, or it
 * couldn't be read, since a conversation is worth showing without it. One call; none for a stranger.
 */
export async function leftOff(
  s: Services,
  repoId: number,
  number: number,
): Promise<number | undefined> {
  if (s.viewerId === null) return undefined;
  return (
    (await markSeen(s, placeIn(repoId, number), 0).catch(() => null)) ??
    undefined
  );
}

/** The viewer got as far as `at` in a conversation: where they left off, unless they've been further. One call. */
export async function reached(
  s: Services,
  repoId: number,
  number: number,
  at: number,
): Promise<void> {
  await markSeen(s, placeIn(repoId, number), at);
}

/** How long a push about what the viewer has open is held (docs/api/push.md). */
const HELD_MS = 5 * 60_000;

/** An issue or a pull request the viewer has open, and when its page was read. */
export interface OpenedSubject {
  readonly repoId: number;
  readonly type: "Issue" | "PullRequest";
  readonly number: number;
  readonly at: number;
  /** Its page is being closed: a push held for it needn't wait any longer. */
  readonly leaving: boolean;
}

/** What's left once a page was looked at: how many are unread, and the subject's own notification, now read. */
export interface Left {
  readonly unread: number | null;
  readonly thread: number | null;
}
const UNSAID: Left = { unread: null, thread: null };

/**
 * The viewer has looked at `subject`: its notification is read, unless something about it happened after its page
 * was read, and pushes about it wait HELD_MS. Answers how many notifications are left unread, and the id of the
 * subject's own when it's now read, for Mark as unread; each null for somebody signed out.
 */
export async function opened(
  s: Services,
  { at, leaving, ...subject }: OpenedSubject,
): Promise<Left> {
  const accountId = s.viewerId;
  if (accountId === null) return UNSAID;
  const now = Date.now();
  return onInbox(s, "inbox opened", (a) =>
    InboxClient.lookedAtSubjects(
      a,
      { accountId },
      {
        subjects: [subject],
        asOf: at,
        viewingUntil: leaving ? now : now + HELD_MS,
      },
    ),
  );
}

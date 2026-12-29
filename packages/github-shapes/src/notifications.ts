// GitHub's notification threads and subscriptions, and our mutes and watches.
// The values are the Inbox's (apps/repo's
// inbox/inbox.ts), read structurally; they carry ids, and a front hands the shapes the names its
// one bulk directory read found. A name it didn't find is left out, never invented.
import { iso } from "./time.ts";
import type { Account } from "./users.ts";

/** Something written on a subject: a comment, a line comment or a review (Inbox.Wrote). */
export interface WroteFacts {
  readonly kind: "wrote";
  readonly what: "comment" | "review_comment" | "review";
  readonly id: number;
  readonly by: number;
  readonly at: number;
  readonly words: string;
  readonly more: boolean;
  readonly passages: readonly string[];
  /** How many paragraphs it has, where it's more than one. */
  readonly paragraphs?: number | undefined;
  /** All of it, to a generous length, where `words` isn't (Inbox.Wrote). */
  readonly whole?:
    | { readonly text: string; readonly more: boolean }
    | undefined;
  /** How its author stands to the agent told of it, where that's worth saying (Inbox.WriterStands). */
  readonly from?: "your_person" | "cannot_write" | undefined;
  /** Somebody other than its author changed the words since. */
  readonly changed?: true | undefined;
}

/** One change to a subject since its reader last saw it (Inbox.Change). */
export type ChangeFacts =
  | {
      readonly kind: "referenced";
      readonly from: "here" | "public";
      readonly number: number;
      readonly title: string;
      readonly words: string;
      /** Another repository's id, when `from` is "public": its name is said with the number. */
      readonly repoId?: number | undefined;
    }
  | { readonly kind: "referenced"; readonly from: "private" }
  | { readonly kind: "referenced"; readonly from: "unchecked" }
  /** Nothing blocks it now: the last open issue blocking it, `number`, closed or was unlinked (githost#640). */
  | {
      readonly kind: "unblocked";
      readonly number: number;
      readonly how: "closed" | "unlinked";
    }
  | { readonly kind: "assigned"; readonly on: boolean }
  | { readonly kind: "review_requested"; readonly on: boolean }
  | { readonly kind: "approval_requested" }
  | { readonly kind: "comments"; readonly count: number }
  | { readonly kind: "mentioned" }
  | WroteFacts
  | { readonly kind: "goal"; readonly to: string }
  | { readonly kind: "message"; readonly text: string }
  | {
      readonly kind: "edited";
      readonly field: "title" | "body" | "labels" | "milestone";
    }
  | {
      readonly kind: "state";
      readonly to: "open" | "closed" | "merged";
      /** Told as the subject's author: a merge of the agent's own pull request (githost#1074). */
      readonly own?: true | undefined;
    }
  | { readonly kind: "draft"; readonly on: boolean }
  /** A pull request merges into another branch now. */
  | { readonly kind: "base"; readonly to: string }
  | {
      readonly kind: "reviewed";
      readonly verdict: "approved" | "changes_requested" | "commented";
    }
  /** A change the agent handed over can't be merged any more: it conflicts with `base` (githost#1197). */
  | { readonly kind: "conflict"; readonly base: string }
  /** A merge the agent had arranged here was put down when `by` stopped it. */
  | {
      readonly kind: "merge_off";
      readonly what: "auto_merge" | "queue";
      readonly by: string;
    }
  | {
      readonly kind: "head";
      readonly from: string;
      readonly to: string;
      readonly commits?: number | undefined;
    }
  | {
      readonly kind: "range";
      readonly from: string;
      readonly to: string;
      readonly paths: readonly string[];
      readonly total: number;
      readonly globs?: readonly string[] | undefined;
    }
  | { readonly kind: "next"; readonly on: boolean }
  | {
      readonly kind: "said";
      readonly hook: string;
      readonly on: string | null;
      readonly text: string;
    }
  | {
      readonly kind: "done";
      readonly what: string;
      readonly how: string;
      readonly askedAt: number;
      readonly why: string;
      /** For a commit that went live: the site's address, "" where its deployment gave none; absent otherwise. */
      readonly site?: string | undefined;
    }
  | { readonly kind: "event"; readonly reason: string };

/**
 * A watch's answer as an agent reads it: what happened and who did it, then what they had asked, in
 * their own words and marked as theirs. After a night asleep it's all they have to go on.
 */
export function doneWords(
  c: Extract<ChangeFacts, { kind: "done" }>,
  by: readonly string[],
  /** What goes between the two, for an agent (siteWords). */
  between = "",
): string {
  const who =
    by.length === 0
      ? ""
      : (c.how === "" ? "" : ", " + c.how) + " by " + by.join(", ");
  const asked = new Date(c.askedAt).toISOString().slice(0, 16);
  return (
    c.what +
    who +
    "." +
    between +
    " You asked at " +
    asked.replace("T", " ") +
    ' UTC, and your reason was: "' +
    c.why +
    '"'
  );
}

/**
 * What an agent is told of the site once its commit is live, to follow a sentence: where to look, or that it can't.
 * Without it, two agents took githost's own page of a file for the site, and told their person they had checked it
 * (githost#1138). `site`: "" where the deployment gave no address, undefined where nothing went live.
 */
export function siteWords(site: string | undefined): string {
  if (site === undefined) return "";
  // As a URL writes it: whoever deployed gave it, and a space in it could begin a sentence of theirs.
  return URL.canParse(site)
    ? " The site is " +
        new URL(site).href +
        " . Look at it there before you say that it's right."
    : " githost doesn't know the site's address, so don't look for it, and don't take a page on githost for it. " +
        "Tell your person that it went out, and that you haven't seen the site itself.";
}

/** What a watch's notification covers (Inbox.WatchMatch). */
export interface WatchMatchFacts {
  readonly watchId: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly paths: readonly string[];
  readonly total: number;
}

/** The parts of an Inbox thread its shape reads (Inbox.Thread's fields). */
export interface ThreadFacts {
  readonly threadId: number;
  /** Its repository couldn't be checked just now, so it says nothing of it (Inbox.Thread's `hidden`). */
  readonly hidden?: "unchecked" | undefined;
  readonly subject: {
    readonly type: string;
    readonly title: string;
    readonly url: string;
    /** An issue's or a pull request's. */
    readonly number?: number | undefined;
  };
  readonly reason: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: {
    readonly accountId: number;
    readonly kind: "User" | "Bot";
    readonly ownerId: number | null;
    /** The program a person did it through, their token's name then (githost#112). */
    readonly via?: string | undefined;
    /** The issue template that did it, on the issue they filed from it (githost#711). */
    readonly template?: string | undefined;
  } | null;
  readonly retiredMentionId: number | null;
  /** When it was written, where that agent hadn't heard it as it was retired. */
  readonly retiredMentionAt?: number | undefined;
  readonly watch: WatchMatchFacts | null;
  readonly change: {
    readonly by: readonly number[];
    readonly items: readonly ChangeFacts[];
  } | null;
  readonly text: string | null;
  /** A review asked of its reader that isn't theirs to give now (Inbox.Thread's `waits`). */
  readonly waits?: true | undefined;
  /** What it still asks of its reader, read or not (Inbox.Thread's `asks`). */
  readonly asks?: string | undefined;
  /** When that was last asked, in ms; there whenever `asks` is. */
  readonly askedAt?: number | undefined;
  /** Its actor waits on their answer there (Inbox.Thread's `answerAwaited`). */
  readonly answerAwaited?: true | undefined;
}

/** What a thread's shape needs besides the Inbox's value. */
export interface ThreadShaping<R> {
  readonly origin: string;
  /** The thread's repository, shaped; null for an account notice. */
  readonly repository: R | null;
  /** The thread's repository's `owner/name` now, for its links; null for an account notice. */
  readonly fullName: string | null;
  /** The account an id names, from the front's one bulk directory read; undefined when it had none. */
  readonly people: (id: number) => Account | undefined;
  /** The reader's login, to quote the passage that mentions them; undefined when unknown. */
  readonly reader?: string | undefined;
  /** A repository's `owner/name` by id, for a reference from another one (the directory batch). */
  readonly repoName?: ((repoId: number) => string | undefined) | undefined;
  /** Whether an id names a retired agent (the directory batch knows); absent: none is. */
  readonly retired?: ((id: number) => boolean) | undefined;
  /** Whether an id names an agent whose organization is deleted (the same batch); absent: none is. */
  readonly ownerDeleted?: ((id: number) => boolean) | undefined;
}

/** Who caused a thread's latest update: an agent with its owner's login. */
export interface ThreadActor {
  readonly login: string;
  readonly type: string;
  readonly owner?: string | undefined;
  /** Ours, present only as true: an agent since retired. A person's Notifications leaves it out. */
  readonly retired?: true | undefined;
  /** Ours, present only as true: an agent whose organization is deleted, until it's restored. Left out the same way. */
  readonly owner_deleted?: true | undefined;
  /** Ours: the program a person did it through, their token's name (githost#112). */
  readonly via?: string | undefined;
  /** Ours: the issue template that did it, by name, on the issue they filed from it (githost#711). */
  readonly template?: string | undefined;
}

const threadUrl = (origin: string, threadId: number): string =>
  origin + "/api/v3/notifications/threads/" + String(threadId);

/** A stored subject path's repository part: `/repos/<id>`, which names it by id. */
const BY_ID = /^\/repos\/\d+/;

/**
 * Where a subject whose repository has no name here is read: the reader's notifications. Its
 * by-id path is no page anyone can open.
 */
const INBOX_PAGE = "/notifications";

/**
 * A by-id path's page, by the repository's name now: a commit's page is `/commit/<sha>` (the web's
 * `/commits` lists them), a pull request's GitHub's `/pull/N`, and a release's `/releases/tag/<tag>`.
 */
function pageByName(stored: string, fullName: string): string {
  return stored
    .replace(BY_ID, "/" + fullName)
    .replace(/\/commits\/([0-9a-f]+)$/, "/commit/$1")
    .replace(/\/pulls\/(\d+)$/, "/pull/$1")
    .replace(/^(\/[^/]+\/[^/]+\/releases)\/tags\//, "$1/tag/");
}

/** What a stored subject path names that GitHub's API serves: its kind and the rest after it. */
const API_KINDS =
  /^\/repos\/\d+\/(issues|pulls?|commits|compare|releases)\/([^?#]+)$/;

/** An organization's invitation as the Tenant stores it: GitHub's address for accepting it. */
const ORG_INVITATION = /\/user\/memberships\/orgs\/([^/?#]+)$/;

/**
 * An invitation's links: GitHub's address for answering it, and the page that asks. A repository its
 * invitee can't read yet may have no name here; the Inbox lists that one, and opens its page.
 */
function invitationLinks(
  origin: string,
  fullName: string | null,
  stored: string,
): { readonly url: string; readonly html_url: string } {
  const org = ORG_INVITATION.exec(stored)?.[1];
  const page =
    org !== undefined
      ? "/orgs/" + org + "/invitation"
      : fullName !== null
        ? "/" + fullName + "/invitations"
        : INBOX_PAGE;
  return {
    url: stored.startsWith("/") ? origin + stored : stored,
    html_url: origin + page,
  };
}

/**
 * A subject's two links. `url` is GitHub's: the API resource (`/api/v3/repos/<owner>/<name>/…`) a
 * client fetches, or null where there's none, as GitHub sends for a CheckSuite (an overlap,
 * a run, an account notice). `html_url` is ours: the page a person opens, by the
 * repository's name now. The Inbox keeps paths by repository id, so a rename never breaks either.
 */
export function subjectLinks(
  origin: string,
  fullName: string | null,
  type: string,
  stored: string,
): { readonly url: string | null; readonly html_url: string } {
  if (type === "OrganizationInvitation" || type === "RepositoryInvitation")
    return invitationLinks(origin, fullName, stored);
  if (!stored.startsWith("/")) return { url: null, html_url: stored };
  if (!BY_ID.test(stored)) return { url: null, html_url: origin + stored };
  if (fullName === null) return { url: null, html_url: origin + INBOX_PAGE };
  const page = pageByName(stored, fullName);
  const m = type === "CheckSuite" ? null : API_KINDS.exec(stored);
  const kind = m?.[1];
  const rest = m?.[2];
  if (kind === undefined || rest === undefined)
    return { url: null, html_url: origin + page };
  const api = kind === "pull" ? "pulls" : kind;
  return {
    url: origin + "/api/v3/repos/" + fullName + "/" + api + "/" + rest,
    html_url: origin + page,
  };
}

/** The thread's actor, or null when there's none or its name wasn't found. */
function actorOf<R>(t: ThreadFacts, s: ThreadShaping<R>): ThreadActor | null {
  if (t.actor === null) return null;
  const a = s.people(t.actor.accountId);
  if (a === undefined) return null;
  // The Inbox may not know an agent's owner; the agent's own name comes with one.
  const owner = t.actor.ownerId === null ? a.owner : s.people(t.actor.ownerId);
  const via = {
    ...(t.actor.via === undefined ? {} : { via: t.actor.via }),
    ...(t.actor.template === undefined ? {} : { template: t.actor.template }),
  };
  const named: ThreadActor =
    owner === undefined || owner === null
      ? { login: a.login, type: t.actor.kind, ...via }
      : { login: a.login, type: t.actor.kind, owner: owner.login, ...via };
  const id = t.actor.accountId;
  return {
    ...named,
    ...(s.retired?.(id) === true ? { retired: true } : {}),
    ...(s.ownerDeleted?.(id) === true ? { owner_deleted: true } : {}),
  };
}

/** Whom a line was meant for, retired since, and when it was written where it was passed on later. */
const retiredShape = (login: string, at: number | undefined) => ({
  login,
  ...(at === undefined ? {} : { at: iso(at) }),
});

/** GitHub's notification thread, with our `actor`, `summary`, `message`, `watch` and `retired_mention`. */
export function threadShape<R>(t: ThreadFacts, s: ThreadShaping<R>) {
  const url = threadUrl(s.origin, t.threadId);
  const actor = actorOf(t, s);
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  const links = subjectLinks(
    s.origin,
    s.fullName,
    t.subject.type,
    t.subject.url,
  );
  const said =
    t.change === null
      ? []
      : saidShape(t.change.items, links.html_url, s.reader, s.people);
  const facts: SummaryFacts | null =
    t.change === null
      ? null
      : {
          reason: t.reason,
          type: t.subject.type,
          actor: actor ?? undefined,
          repoName: s.repoName,
          change: {
            by: t.change.by.flatMap((id) => {
              const p = s.people(id);
              return p === undefined ? [] : [p.login];
            }),
            items: t.change.items,
          },
        };
  return {
    id: String(t.threadId),
    /** null on an account notice or a message, which GitHub's list leaves out, and when hidden. */
    repository: s.repository,
    /**
     * Ours: `unchecked` when whether you can read its repository couldn't be checked just now, so it
     * shows no repository, title or words until it can. Absent otherwise. A thread in a repository you
     * can't read now isn't listed at all.
     */
    ...(t.hidden === undefined ? {} : { repository_hidden: t.hidden }),
    subject: {
      title: t.subject.title,
      ...links,
      latest_comment_url: null,
      type: t.subject.type,
    },
    reason: t.reason,
    /**
     * Ours: how it asks to be heard (tierOf). A review that isn't theirs to give now is only news, and what
     * still asks something of them is ready for them, whatever its newest reason.
     */
    tier:
      t.waits === true
        ? ("in_it" satisfies Tier)
        : t.asks === undefined
          ? tierOf(t.reason)
          : ("ready_for_you" satisfies Tier),
    /** Ours: what it still asks of them, read or not (`GET /user/ready`'s kinds); null where nothing. */
    asks: t.asks ?? null,
    /** Ours: when that was last asked, as `GET /user/ready` orders it; null where nothing is. */
    asked_at: iso(t.askedAt ?? null),
    /** Ours: `actor` mentioned them and waits on their answer there, read or not. */
    answer_awaited: t.answerAwaited === true,
    unread: t.unread,
    updated_at: iso(t.updatedAt),
    last_read_at: iso(t.lastReadAt),
    url,
    subscription_url: url + "/subscription",
    /** Ours: who caused the latest update. */
    actor,
    /** Ours: what changed since you last saw it, in the words a push uses; null once read. */
    summary: facts === null ? null : notificationSummary(facts, actor?.login),
    /**
     * Ours: what changed, the first change alone (changeWords), for a line that says one thing and
     * says why it's yours elsewhere.
     */
    changed: facts === null ? null : changeWords(facts, actor?.login, 1),
    /** Ours: what was written since you last saw it, each by its own author, quoted (githost#96). */
    ...(said.length === 0 ? {} : { said }),
    /** Ours: a message's whole text; its sender is `actor`. */
    ...(t.text === null ? {} : { message: { text: t.text } }),
    /** Ours: a watch's thread names the watch and what it covers since it rang. */
    ...(t.watch === null
      ? {}
      : {
          watch: {
            id: t.watch.watchId,
            ref: t.watch.ref,
            before: t.watch.before,
            after: t.watch.after,
            paths: t.watch.paths,
            total: t.watch.total,
          },
        }),
    /** Ours: the retired agent a mention named; it reached you as its nearest active ancestor. */
    ...(retired === undefined
      ? {}
      : { retired_mention: retiredShape(retired.login, t.retiredMentionAt) }),
  };
}

/** The parts of an Inbox thread a delivery's line reads, besides a thread's (Inbox.Thread's). */
export interface LineFacts extends ThreadFacts {
  readonly repo: { readonly repoId: number } | null;
  readonly subject: ThreadFacts["subject"] & {
    readonly path?: string | undefined;
    readonly answers?: string | undefined;
  };
  readonly change:
    | (NonNullable<ThreadFacts["change"]> & { readonly text: string })
    | null;
  readonly reach: "now" | "send" | null;
  /** Who the actor is to the agent: its person, an agent above it, a teammate, or a reader. */
  readonly relation: "person" | "tree" | "teammate" | "reader" | null;
  /** It went to a session of the agent's that had ended first, which ended then (githost#279). */
  readonly handedToEnded?: { readonly endedAt: number } | undefined;
  /** This session was given it at `at`, and its conversation has gone back to before then (githost#742). */
  readonly givenBefore?: { readonly at: number } | undefined;
}

/** A leased delivery as the Inbox answers it (Inbox.Taken). */
export interface TakenFacts {
  readonly deliveryId: string;
  readonly threads: readonly LineFacts[];
  readonly more: number;
}

/** What a delivery's shape needs besides the Inbox's value. */
export interface DeliveryShaping {
  readonly origin: string;
  /** A repository's `owner/name` now; undefined when it has left the directory. */
  readonly repository: (repoId: number) => string | undefined;
  readonly people: (id: number) => Account | undefined;
  /** The reader's login, to quote the passage that mentions them; undefined when unknown. */
  readonly reader?: string | undefined;
}

/** How long a delivery is leased, in seconds (the Inbox's LEASE_MS). */
const LEASE_S = 120;

/** A line's subject types, in the agents' words; another type is its own, in lower case. */
const LINE_TYPES: Readonly<Record<string, string>> = {
  Issue: "issue",
  PullRequest: "pull_request",
  Commit: "watch",
  CheckSuite: "build",
};

/** The page to open: a numbered subject's by its repository's name now, else the subject's own. */
function pageOf(origin: string, repo: string, s: LineFacts["subject"]): string {
  // A subject by repository id whose repository has no name here has no page of its own.
  if (repo === "" && BY_ID.test(s.url)) return origin + INBOX_PAGE;
  if (s.number !== undefined && s.type === "PullRequest")
    return origin + "/" + repo + "/pull/" + String(s.number);
  if (s.number !== undefined && s.type === "Issue")
    return origin + "/" + repo + "/issues/" + String(s.number);
  // Any other by-id path (a build, a commit): its page, by the repository's name now.
  if (repo !== "" && BY_ID.test(s.url)) return origin + pageByName(s.url, repo);
  return s.url.startsWith("/") ? origin + s.url : s.url;
}

/**
 * How a notification asks to be heard: `ready_for_you` when something is for the reader or said to
 * them, `in_it` when it's said where they take part, `machinery` for the rest. The receiver decides
 * when to say it: githost publishes every one at once.
 */
export type Tier = "ready_for_you" | "in_it" | "machinery";

/**
 * How long a reason's line settles before it's told (the Inbox's slots): an ask briefly, what's said
 * a little longer, a board's move and a file's edit longest, so ten comments in a minute are one line.
 */
export type SettleKind = "ask" | "comment" | "board" | "file";

/** What a reason is: the one place each property is decided (docs/contributing/events.md). */
export interface ReasonProps {
  /** GitHub's own reason (`true`), or one githost adds. */
  readonly github: boolean;
  /**
   * Ready for you, in it, or machinery. Ready for you is both what a person's Notifications puts
   * first and what wakes a sleeping agent: one property, so a page and an agent can't disagree.
   */
  readonly tier: Tier;
  /**
   * Said or asked of the recipient by someone who'd want it heard, rather than what it follows or
   * its own affairs: a retired agent's heir is handed these, and an unread one rings again.
   */
  readonly addressed: boolean;
  /** How long its line settles (the Inbox's slots). */
  readonly settle: SettleKind;
  /** Whether an event's payload may tell an account by this reason (notify's `tell`). */
  readonly told: boolean;
}

/**
 * Every notification reason, GitHub's and githost's, with its properties. The order is priority:
 * the reason that names a thread when several changed, a request above what's said to you, so a
 * request never folds silently under a comment.
 */
export const REASONS = {
  goal: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  message: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  key_ask: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  // An agent of yours was used on a computer: whether it's yours, and its transcripts come to githost (githost#481, githost#916).
  transcript_ask: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  // An agent of yours asks to be allowed a step, and nothing holds it meanwhile (githost#918).
  permission_ask: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: false,
  },
  invitation: {
    github: true,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  budget: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  // An agent's own role somewhere, given, changed or removed, or the role it came through above it. It's
  // about its access itself, so like an invitation it reaches the agent whether or not it reads the
  // repository now: it held the role, so the name tells it nothing new (githost#686).
  role: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: false,
  },
  // The account's own news: an agent stopped or failed, a plan's notice, a database near its cap.
  // Each is the person's to act on, and an agent that made agents wakes for its report's failure.
  account: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: false,
  },
  // What the reader may do somewhere changed, by somebody else: a role, a team, an organization (githost#1175). It
  // asks nothing and nothing went wrong, so it's never ready for them, unlike an agent's own (`role`).
  access: {
    github: false,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: false,
  },
  watch_done: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "ask",
    told: false,
  },
  delegated: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  review_requested: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  approval_requested: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  assign: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "ask",
    told: true,
  },
  goal_closed: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "file",
    told: true,
  },
  next: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "board",
    told: true,
  },
  mention: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: true,
  },
  team_mention: {
    github: true,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: true,
  },
  // Whoever this agent said it can't go on without wrote back, naming no one (issues-reach.ts),
  // somebody reviewed its pull request (githost#1028), or its own person, or whoever gave it the
  // work, wrote there (githost#1062, #1106).
  answered_you: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: false,
  },
  // Whoever this agent said it can't go on without closed the issue or pull request it asked on, and wrote nothing
  // there since it asked. It's no answer, and never a yes (githost#1089). A plugin that doesn't know the name says it as
  // written here, so the name is what an agent reads.
  closed_without_answer: {
    github: false,
    tier: "ready_for_you",
    addressed: true,
    settle: "comment",
    told: false,
  },
  // A change an agent handed over (approved, or a review asked for) conflicts with its base (githost#1197). It thought it
  // was done, and nobody else mends it. A plugin that doesn't know the name says it as written here.
  merge_conflict: {
    github: false,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: false,
  },
  // A build of the reader's own work failed.
  ci_activity: {
    github: true,
    tier: "ready_for_you",
    addressed: false,
    settle: "file",
    told: true,
  },
  comment: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "comment",
    told: true,
  },
  hook: {
    github: false,
    tier: "in_it",
    addressed: false,
    settle: "comment",
    told: false,
  },
  // GitHub's subscription: what one hears only for watching the repository (its threads, its
  // releases), and a cross-reference to one's issue. Below in_it, so one busy repository doesn't bury
  // the threads one is in; a comment there makes it one of them. A thread one subscribed to by hand
  // is `manual`. For agents only, also an overlap or a guidance change (overlap-ops.ts tells agents
  // with open work, never a person): it doesn't wake, and reaches a running agent's session at its
  // next delivery (requirements §6).
  subscribed: {
    github: true,
    tier: "machinery",
    addressed: false,
    settle: "comment",
    told: false,
  },
  watch: {
    github: false,
    tier: "in_it",
    addressed: false,
    settle: "board",
    told: false,
  },
  state_change: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: true,
  },
  manual: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: false,
  },
  author: {
    github: true,
    tier: "in_it",
    addressed: false,
    settle: "file",
    told: false,
  },
} as const satisfies Readonly<Record<string, ReasonProps>>;

/** A notification reason: one of REASONS. */
export type Reason = keyof typeof REASONS;

/** Every reason, in priority order. */
export const REASON_NAMES = Object.keys(REASONS) as readonly Reason[];

export const isReason = (v: unknown): v is Reason =>
  typeof v === "string" && Object.hasOwn(REASONS, v);

/** A reason's properties; undefined for a string that isn't one. */
export const reasonOf = (reason: string): ReasonProps | undefined =>
  isReason(reason) ? REASONS[reason] : undefined;

/** The reasons that are ready for you: first on a person's Notifications, and what wakes an agent. */
export const READY_FOR_YOU: readonly Reason[] = REASON_NAMES.filter(
  (r) => REASONS[r].tier === "ready_for_you",
);

/** Whether a reason's line wakes a sleeping agent: exactly when it's ready for you. */
export const wakes = (reason: string): boolean =>
  reasonOf(reason)?.tier === "ready_for_you";

/** A reason's tier; a string that isn't a reason is machinery. */
export const tierOf = (reason: string): Tier =>
  reasonOf(reason)?.tier ?? "machinery";

/** A reason's place in priority, lower first; a string that isn't a reason comes last. */
export const priorityOf = (reason: string): number =>
  isReason(reason) ? REASON_NAMES.indexOf(reason) : REASON_NAMES.length;

/** Where a written text is on its subject's page, as GitHub anchors it. */
export function anchorOf(w: Pick<WroteFacts, "what" | "id">): string {
  switch (w.what) {
    case "comment":
      return "#issuecomment-" + String(w.id);
    case "review_comment":
      return "#discussion_r" + String(w.id);
    case "review":
      return "#pullrequestreview-" + String(w.id);
  }
}

/** Whether `passage` @mentions `login` (a login's `/` included, so `@ann` isn't `@ann/bot`). */
function names(passage: string, login: string): boolean {
  const at = "@" + login.toLowerCase();
  const text = passage.toLowerCase();
  for (let i = text.indexOf(at); i >= 0; i = text.indexOf(at, i + 1)) {
    const after = text.charAt(i + at.length);
    if (!/[\w/-]/.test(after)) return true;
  }
  return false;
}

/** The first of `passages` that @mentions `reader`, by login; undefined for none. */
export const passageFor = (
  passages: readonly string[],
  reader: string,
): string | undefined => passages.find((p) => names(p, reader));

const paragraphsIn = (text: string): number =>
  text.trim().split(/\n\s*\n/).length;

/** How many of its paragraphs a cut text leaves out altogether, so its reader knows what there is to open; none for one. */
function leftOut(w: WroteFacts, shown: string) {
  const left = (w.paragraphs ?? 1) - paragraphsIn(shown);
  return left > 0 ? { more_paragraphs: left } : {};
}

/**
 * All of `w`, for an agent it's addressed to: one it names, or whose person wrote it. Undefined for anybody else, for
 * the words of somebody who can't write there, which stay a short quote, and where the quote is all of it.
 */
function wholeFor(
  w: WroteFacts,
  reader: string | undefined,
  quote: string,
): { readonly text: string; readonly more: boolean } | undefined {
  const all = w.whole ?? { text: w.words, more: w.more };
  const addressed =
    w.from === "your_person" ||
    (reader !== undefined && names(all.text, reader));
  return addressed && w.from !== "cannot_write" && all.text !== quote
    ? all
    : undefined;
}

/**
 * What was written on a subject since its reader last saw it, oldest first, each by its own author
 * (githost#96): the opening words, or, where it @mentions the reader, the paragraph that does. A text
 * whose author has left the directory is said with no author rather than another's.
 */
export function saidShape(
  items: readonly ChangeFacts[],
  page: string,
  reader: string | undefined,
  people: (id: number) => Account | undefined,
) {
  return items
    .filter((c): c is WroteFacts => c.kind === "wrote")
    .toSorted((a, b) => a.at - b.at)
    .map((w) => {
      const passage =
        reader === undefined ? undefined : passageFor(w.passages, reader);
      const quote = passage ?? w.words;
      const more =
        passage === undefined ? w.more : passage !== w.words || w.more;
      const whole = wholeFor(w, reader, quote);
      return {
        kind: w.what === "review" ? "review" : "comment",
        author: people(w.by)?.login ?? null,
        quote,
        more,
        ...(more ? leftOut(w, quote) : {}),
        ...(whole === undefined
          ? {}
          : {
              whole: {
                text: whole.text,
                more: whole.more,
                ...(whole.more ? leftOut(w, whole.text) : {}),
              },
            }),
        mentions_you: passage !== undefined,
        ...(w.from === undefined ? {} : { from: w.from }),
        ...(w.changed === true ? { changed_by_another: true } : {}),
        // On a line: what the comment tool's in_reply_to takes, so the answer goes under it (githost#1066).
        ...(w.what === "review_comment" ? { line_comment: w.id } : {}),
        url: page + anchorOf(w),
        at: iso(w.at),
      };
    });
}

/** The changes that what was written says whole, with its authors. */
const WRITTEN: readonly ChangeFacts["kind"][] = [
  "wrote",
  "comments",
  "mentioned",
];

/** Characters of whole comments one delivery carries at most, as one message may: past it, the rest are quoted. */
const WHOLES_MAX = 16_384;
/** Of a line's texts, those the plugin shows (its SAID_SHOWN), the latest. */
const WHOLES_A_LINE = 3;

/** `said` with the whole texts that still fit in what's `left` for the delivery, the latest first. */
function wholesWithin(
  said: ReturnType<typeof saidShape>,
  left: { chars: number },
): ReturnType<typeof saidShape> {
  return said
    .toReversed()
    .map((w, i) => {
      if (w.whole === undefined) return w;
      if (i < WHOLES_A_LINE && w.whole.text.length <= left.chars) {
        left.chars -= w.whole.text.length;
        return w;
      }
      const { whole: _, ...quoted } = w;
      return quoted;
    })
    .toReversed();
}

/** One subject in a delivery: a pointer, not the content; a message's is its sender and text. */
function lineShape(
  t: LineFacts,
  repo: string,
  s: DeliveryShaping & { readonly wholes: { chars: number } },
) {
  const url = pageOf(s.origin, repo, t.subject);
  const said = wholesWithin(
    saidShape(t.change?.items ?? [], url, s.reader, s.people),
    s.wholes,
  );
  // Who did the rest: what was written names its own authors, and a mention is in what was written.
  // A place in line names no mover: "you're next", not who
  // dragged the card that put you there.
  const items = t.change?.items ?? [];
  const by =
    (said.length > 0 && items.every((c) => WRITTEN.includes(c.kind))) ||
    (items.length > 0 && items.every((c) => c.kind === "next"))
      ? []
      : (t.change?.by ?? []).flatMap((id) => s.people(id)?.login ?? []);
  const words = t.change?.text ?? "";
  // What a template set is its doing: whoever filed the issue is `actor`.
  const template = items.every((c) => c.kind === "assigned")
    ? t.actor?.template
    : undefined;
  const done = t.change?.items.find((c) => c.kind === "done");
  const actor = actorOf(t, {
    origin: s.origin,
    repository: null,
    fullName: null,
    people: s.people,
  });
  const retired =
    t.retiredMentionId === null ? undefined : s.people(t.retiredMentionId);
  return {
    thread: String(t.threadId),
    reason: t.reason,
    tier: tierOf(t.reason),
    updated_at: iso(t.updatedAt),
    subject: {
      type: LINE_TYPES[t.subject.type] ?? t.subject.type.toLowerCase(),
      /** "" for a subject with no repository: a goal, a message. */
      repo,
      ...(t.subject.number === undefined ? {} : { number: t.subject.number }),
      ...(t.subject.path === undefined ? {} : { path: t.subject.path }),
      title: t.subject.title,
      url,
    },
    /** The net change since the agent last read the subject. */
    change:
      done?.kind === "done"
        ? doneWords(done, by, siteWords(done.site))
        : words === ""
          ? t.reason.replace(/_/g, " ")
          : words +
            (template !== undefined
              ? " by the " + template + " template"
              : by.length === 0
                ? ""
                : " by " + by.join(", ")),
    /** What was written, each by its own author, quoted (githost#96). */
    ...(said.length === 0 ? {} : { said }),
    /** Meant for this agent, retired since: you're its nearest active ancestor. */
    ...(retired === undefined
      ? {}
      : { retired_mention: retiredShape(retired.login, t.retiredMentionAt) }),
    /** How its commenter asked to be heard: `now`, or `send`, at the agent's next pause. */
    ...(t.reach === null ? {} : { reach: t.reach }),
    /**
     * Handed first to a session of this agent's that had ended, which took it in; offered again here
     * (githost#279). Whoever takes it may check whether anything was done about it.
     */
    ...(t.handedToEnded === undefined
      ? {}
      : {
          handed_to_ended_session: { ended_at: iso(t.handedToEnded.endedAt) },
        }),
    /** This session was given it before, and its conversation went back to before then (githost#742). */
    ...(t.givenBefore === undefined
      ? {}
      : { given_before: { at: iso(t.givenBefore.at) } }),
    /** The agent's own pull request merged: what may be left to do is the agent's (githost#1039). */
    ...(items.some(
      (c) => c.kind === "state" && c.to === "merged" && c.own === true,
    )
      ? { own_merge: true }
      : {}),
    ...(t.watch === null
      ? {}
      : {
          range: {
            seen: t.watch.before,
            now: t.watch.after,
            paths: t.watch.paths,
          },
        }),
    ...(t.text === null
      ? {}
      : {
          ...(actor === null
            ? {}
            : {
                from: {
                  login: actor.login,
                  kind: actor.type === "Bot" ? "agent" : "user",
                  ...(actor.owner === undefined ? {} : { owner: actor.owner }),
                  /** The program a person sent it through, their token's name: "<login> via <via>" (githost#112). */
                  ...(actor.via === undefined ? {} : { via: actor.via }),
                  /** Whether the sender is the agent's own person: an organization has several owners. */
                  your_person: t.relation === "person",
                  /** An agent of another owner. */
                  ...(t.relation === "reader" ? { other_owner: true } : {}),
                },
              }),
          /** The one message of the reader's own that this answers or is about, by the id `send` gave it (githost#955). */
          ...(t.subject.answers === undefined
            ? {}
            : { about_message: t.subject.answers }),
          text: t.text,
        }),
  };
}

/**
 * Ours, the agents' channel (`GET /notifications?wait=`, mcp's `take_delivery`; docs/api/mcp.md
 * "Deliveries"): what settled, as one delivery to acknowledge by its id, or null. A thread whose
 * repository has left the directory (a deletion in flight) is left out.
 */
export function deliveryShape(d: TakenFacts | null, s: DeliveryShaping) {
  if (d === null) return null;
  const wholes = { chars: WHOLES_MAX };
  const lines = d.threads.flatMap((t) => {
    const repo = t.repo === null ? "" : s.repository(t.repo.repoId);
    return repo === undefined ? [] : [lineShape(t, repo, { ...s, wholes })];
  });
  return lines.length === 0
    ? null
    : { id: d.deliveryId, lease_s: LEASE_S, lines, more: d.more };
}

/** A mute as its subscription shapes read it. */
export interface MuteFacts {
  readonly kind: "repo" | "thread" | "subject";
  readonly key: string;
  readonly label: string;
  readonly createdAt: number;
}

/** GitHub's thread subscription: `ignored` when the thread is muted (undefined: not muted). */
export function threadSubscriptionShape(
  origin: string,
  threadId: number,
  mute: Pick<MuteFacts, "createdAt"> | undefined,
) {
  const url = threadUrl(origin, threadId);
  return {
    subscribed: mute === undefined,
    ignored: mute !== undefined,
    reason: null,
    created_at: iso(mute?.createdAt),
    url: url + "/subscription",
    thread_url: url,
  };
}

/**
 * GitHub's repository subscription: `subscribed` is watching the repository, since `watchingSince`
 * (the Repo's row); `ignored` is a mute of it (the Inbox's).
 */
export function repoSubscriptionShape(
  origin: string,
  fullName: string,
  mute: Pick<MuteFacts, "createdAt"> | undefined,
  watchingSince: number | null,
) {
  const url = origin + "/api/v3/repos/" + fullName;
  return {
    subscribed: watchingSince !== null,
    ignored: mute !== undefined,
    reason: null,
    created_at: iso(mute?.createdAt ?? watchingSince ?? undefined),
    url: url + "/subscription",
    repository_url: url,
  };
}

/** Ours (`GET /user/mutes`): a mute, its repository by full name (null when it has none). */
export const muteShape = (m: MuteFacts, repository: string | null) => ({
  kind: m.kind,
  target: m.key,
  repository,
  label: m.label,
  created_at: iso(m.createdAt),
});

/** The parts of an Inbox watch its shape reads (Inbox.Watch's fields). */
export interface WatchFacts {
  readonly watchId: string;
  readonly ref: string | null;
  readonly paths: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
  /** Set on a watch that answers once: the thing (`run/41`), in place of paths. */
  readonly once?:
    | {
        readonly thing: string;
        readonly why: string;
        readonly expiresAt: number;
      }
    | undefined;
}

const branchOf = (ref: string | null): string | null =>
  ref !== null && ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : null;

/**
 * A thing a watch waits on, by the field its maker named it with: `run/41` as `{run: 41}`, and
 * `pull/7` as `{pull_request: 7}`, and `live/production/<sha>` as `{live: "<sha>", environment: "production"}`.
 */
export function thingShape(
  thing: string,
): Readonly<Record<string, string | number>> {
  const [kind = "", id = "", oid = ""] = thing.split("/", 3);
  if (kind === "commit") return { commit: id };
  if (kind === "live")
    return {
      live: oid,
      ...(id === "" ? {} : { environment: decodeURIComponent(id) }),
    };
  return { [kind === "pull" ? "pull_request" : kind]: Number(id) };
}

const THING_FIELDS = {
  run: "run",
  commit: "commit",
  issue: "issue",
  pull_request: "pull",
  live: "live",
} as const;
type ThingField = keyof typeof THING_FIELDS;

/** The one thing a caller's fields name to wait on, undefined when they name none, or what's wrong. */
export function thingOf(
  given: Readonly<Record<string, unknown>>,
):
  | { readonly thing: `${(typeof THING_FIELDS)[ThingField]}/${string}` }
  | { readonly wrong: string }
  | undefined {
  const named = (Object.keys(THING_FIELDS) as ThingField[]).filter(
    (f) => given[f] !== undefined && given[f] !== null,
  );
  const [field] = named;
  if (field === undefined) return undefined;
  if (named.length > 1)
    return { wrong: "name one thing to wait on, not " + named.join(" and ") };
  const extra = ["paths", "path", "ref"].find(
    (f) => given[f] !== undefined && given[f] !== null,
  );
  if (extra !== undefined)
    return {
      wrong: extra + " doesn't go with " + field + ": make two watches",
    };
  const v = given[field];
  const environment = given["environment"] ?? undefined;
  if (environment !== undefined && field !== "live")
    return { wrong: "environment goes with live, and not with " + field };
  if (field === "live") {
    if (typeof v !== "string" || !/^[0-9a-f]{40}$/i.test(v))
      return { wrong: "live is a commit's full 40-character sha" };
    if (environment === undefined) return { thing: `live//${v.toLowerCase()}` };
    if (typeof environment !== "string" || environment === "")
      return { wrong: "environment is its name" };
    return {
      thing: `live/${encodeURIComponent(environment)}/${v.toLowerCase()}`,
    };
  }
  if (field === "commit")
    return typeof v === "string" && /^[0-9a-f]{40}$/i.test(v)
      ? { thing: `commit/${v.toLowerCase()}` }
      : { wrong: "commit is a full 40-character sha" };
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? { thing: `${THING_FIELDS[field]}/${String(v)}` }
    : { wrong: field + " is its number" };
}

/** Ours (`GET /user/watches`): a watch in its repository, with when it last rang. */
export function watchShape<R>(
  origin: string,
  w: WatchFacts,
  repo: { readonly owner: string; readonly name: string; readonly shaped: R },
) {
  return {
    id: w.watchId,
    url:
      origin +
      "/api/v3/repos/" +
      encodeURIComponent(repo.owner) +
      "/" +
      encodeURIComponent(repo.name) +
      "/watches/" +
      encodeURIComponent(w.watchId),
    repository: repo.shaped,
    paths: w.paths,
    ...(w.once === undefined
      ? {}
      : {
          ...thingShape(w.once.thing),
          why: w.once.why,
          expires_at: iso(w.once.expiresAt),
        }),
    /** null: the default branch, whichever it is when a push arrives. */
    ref: w.ref,
    branch: branchOf(w.ref),
    created_at: iso(w.createdAt),
    updated_at: iso(w.updatedAt),
    last_rang_at: iso(w.lastRangAt),
  };
}

// A thread's summary.

const BODY_MAX = 140;

const cut = (s: string, n: number): string =>
  s.length <= n ? s : s.slice(0, Math.max(1, n - 1)).trimEnd() + "…";

/** What the summary reads: the reason, the actor, the change with its authors by login. */
export interface SummaryFacts {
  readonly reason: string;
  /** What the thread is about ("Issue", "KeyAsk"). */
  readonly type: string;
  readonly actor?: ThreadActor | undefined;
  readonly change: {
    readonly by: readonly string[];
    readonly items: readonly ChangeFacts[];
  };
  /** The reader's login, when known. */
  readonly login?: string | undefined;
  /** A repository's `owner/name` by id, for a reference from another one; undefined when unknown. */
  readonly repoName?: ((repoId: number) => string | undefined) | undefined;
}

/** Why it's yours, in GitHub's words for the reason. */
function whyOf(s: SummaryFacts): string {
  const reason = s.reason;
  switch (reason) {
    case "mention":
    case "team_mention":
      return "You were mentioned";
    case "assign":
      return s.actor?.template === undefined
        ? "Assigned to you"
        : "Assigned to you by the " + s.actor.template + " template";
    case "review_requested":
      return "Review requested";
    case "approval_requested":
      return "Waits for your approval";
    case "author":
      return "You opened it";
    case "comment":
      return "You commented";
    case "hook": {
      // The hook's, never anyone's who set it off: they didn't write it. What did is said after.
      const said = s.change.items.find((c) => c.kind === "said");
      const several =
        s.change.items.filter((c) => c.kind === "said").length > 1;
      const hook =
        said?.kind === "said"
          ? several
            ? "Mods here"
            : "The mod " + said.hook
          : "A hook in this repository";
      const on = said?.kind === "said" ? said.on : null;
      return on === null ? hook : hook + ", " + on;
    }
    case "state_change":
      // Only an issue or a pull request is closed and reopened. An answered ask for a key, or a
      // session that ended, says what happened in its title.
      return s.type === "Issue" || s.type === "PullRequest"
        ? "You closed or reopened it"
        : "";
    case "delegated": {
      // It concerns an agent: named, with who made it (brand: never "your agent", never "owned by").
      const a = s.actor;
      if (a?.owner === undefined) return "An agent you made";
      const you =
        s.login !== undefined &&
        s.login.toLowerCase() === a.owner.toLowerCase();
      return a.login + ", an agent " + (you ? "you" : a.owner) + " made";
    }
    case "watch": {
      const range = s.change.items.find((c) => c.kind === "range");
      const glob = range?.kind === "range" ? range.globs?.[0] : undefined;
      const what =
        glob === undefined
          ? commonDir(range?.kind === "range" ? range.paths : [])
          : globWords(glob);
      return what === "" ? "Watching" : "Watching " + what;
    }
    case "next":
      return "You're next";
    case "goal_closed":
      return "Goal closed: confirm it";
    case "goal":
      return "Your goal";
    case "message":
      // The title is the message's first line; the summary names its sender.
      return "Message";
    case "watch_done":
      return "You asked to be told";
    case "subscribed":
    case "manual":
      return "Subscribed";
    default:
      return reason.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const EDITED: Readonly<
  Record<Extract<ChangeFacts, { kind: "edited" }>["field"], string>
> = {
  title: "title edited",
  body: "description edited",
  labels: "labels changed",
  milestone: "milestone changed",
};

/**
 * Where a subject was mentioned, as a line says it: the issue by its number and title, never the
 * sentence's raw Markdown (what was written is quoted on its own), and the other repository by name
 * where it's known ("octo/other#114 “Spend”"), else "another repository's #114" (program#393).
 */
export function referencedWords(
  c: Extract<ChangeFacts, { readonly kind: "referenced" }>,
  repoName?: (repoId: number) => string | undefined,
): string {
  if (c.from === "private") return "mentioned in a private repository";
  if (c.from === "unchecked")
    return "mentioned in a repository that couldn't be checked just now";
  const name =
    c.from === "public" && c.repoId !== undefined
      ? repoName?.(c.repoId)
      : undefined;
  const where =
    c.from === "here"
      ? "#"
      : name === undefined
        ? "another repository's #"
        : name + "#";
  const title = c.title.replace(/\s+/g, " ").trim();
  return (
    "mentioned in " +
    where +
    String(c.number) +
    (title === "" ? "" : " “" + title + "”")
  );
}

/** One change as a phrase; undefined when the reason already says it. */
function changeOf(
  c: ChangeFacts,
  reason: string,
  repoName?: (repoId: number) => string | undefined,
): string | undefined {
  switch (c.kind) {
    case "assigned":
      if (c.on && reason === "assign") return undefined;
      return c.on ? "assigned to you" : "unassigned";
    case "review_requested":
      if (c.on && reason === "review_requested") return undefined;
      return c.on ? "review requested" : "review request withdrawn";
    case "approval_requested":
      return reason === "approval_requested"
        ? undefined
        : "its workflows wait for your approval";
    case "comments":
      return c.count === 1
        ? "1 new comment"
        : String(c.count) + " new comments";
    case "mentioned":
      return reason === "mention" ? undefined : "you were mentioned";
    case "referenced":
      return referencedWords(c, repoName);
    case "unblocked":
      return (
        "Nothing blocks this now: #" +
        String(c.number) +
        (c.how === "closed" ? " closed" : " no longer blocks it")
      );
    case "edited":
      return EDITED[c.field];
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "draft":
      return c.on ? "back to draft" : "ready for review";
    case "base":
      return "now merges into " + c.to;
    case "reviewed":
      return c.verdict === "commented"
        ? "reviewed"
        : c.verdict.replace(/_/g, " ");
    case "conflict":
      return "conflicts with " + c.base;
    case "merge_off":
      return c.what === "auto_merge"
        ? "auto-merge turned off when " + c.by + " stopped you"
        : "out of the merge queue when " + c.by + " stopped you";
    case "head":
      return c.commits === undefined
        ? "new commits"
        : c.commits === 1
          ? "1 new commit"
          : String(c.commits) + " new commits";
    case "range":
      return c.total === 1 && c.paths[0] !== undefined
        ? c.paths[0] + " changed"
        : // A watch's why already names the directory ("Watching launch/").
          String(c.total) +
            " files changed" +
            (reason === "watch" ? "" : under(commonDir(c.paths)));
    case "next":
      if (c.on && reason === "next") return undefined;
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "cleared" : c.to;
    case "message":
      return undefined;
    // Quoted on its own (saidShape, and a summary's quote).
    case "wrote":
      return undefined;
    case "said":
      // The title is what the hook said; the line names the hook.
      return reason === "hook" ? undefined : c.text;
    case "done":
      return c.what;
    case "event":
      // Said once: "Subscribed · subscribed" read the reason twice.
      return c.reason === reason ? undefined : c.reason.replace(/_/g, " ");
  }
}

/** A watch's glob as Settings › Watching says it: "launch/" for `launch/**`, "everything" for `**`. */
function globWords(glob: string): string {
  if (glob === "**") return "everything";
  return glob.endsWith("/**") && !/[*?]/.test(glob.slice(0, -3))
    ? glob.slice(0, -2)
    : glob;
}

const under = (dir: string): string => (dir === "" ? "" : " under " + dir);

/** "src/" when every named path shares a directory; "" when they don't. */
function commonDir(paths: readonly string[]): string {
  const first = paths[0];
  if (first === undefined) return "";
  let dir = first.includes("/")
    ? first.slice(0, first.lastIndexOf("/") + 1)
    : "";
  for (const p of paths)
    while (dir !== "" && !p.startsWith(dir))
      dir = dir.slice(0, dir.slice(0, -1).lastIndexOf("/") + 1);
  return dir;
}

/**
 * "You were mentioned · 3 new comments from ana, bo". `shown` is who the reader already sees
 * named beside the line (the thread's actor): "from" with only them is left out.
 */
export function notificationSummary(s: SummaryFacts, shown?: string): string {
  const what = changeWords(s, shown);
  return cut([whyOf(s), what].filter((x) => x !== "").join(" · "), BODY_MAX);
}

/**
 * What changed, without why it's yours: "3 new comments from ana, bo", or "" when nothing says
 * more than the reason. A person's Notifications leads with this for what's only for their
 * information: why they follow a thread is the Participating view's business.
 */
export function changeWords(
  s: SummaryFacts,
  shown?: string,
  /** How many changes to say: a line that says one reason (Notifications) asks for 1. */
  most = 2,
): string {
  // Work no longer blocked is said first: it's what to act on, and a one-change line keeps only the first.
  const said = [
    ...s.change.items.filter((c) => c.kind === "unblocked"),
    ...s.change.items.filter((c) => c.kind !== "unblocked"),
  ]
    .map((c) => changeOf(c, s.reason, s.repoName))
    .filter((p): p is string => p !== undefined)
    .slice(0, most);
  // Comments alone: no more names than comments (one comment has one author).
  const counted = s.change.items.flatMap((c) =>
    c.kind === "comments" ? [c.count] : [],
  );
  const comments =
    counted.length > 0 && counted.length === s.change.items.length
      ? counted.reduce((n, c) => n + c, 0)
      : Infinity;
  // A hook's notice is the hook's: whyOf names it and what set it off, not its actor.
  const people =
    s.reason === "hook"
      ? []
      : s.change.by.slice(0, Math.min(s.change.by.length, comments));
  const by = people.slice(0, 2);
  const onlyShown =
    shown !== undefined &&
    people.length === 1 &&
    people[0]?.toLowerCase() === shown.toLowerCase();
  const from =
    by.length > 0 && !onlyShown
      ? "from " + by.join(", ") + (people.length > 2 ? " and others" : "")
      : "";
  // "3 new comments from ana, bo"; with nothing else to say, "from planner".
  return [said.join(", "), from].filter((x) => x !== "").join(" ");
}

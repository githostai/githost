// Whose move a pull request waits on, as one sentence for a list row (PullRow): the same words on
// a repository's pull requests and on /pulls, from whichever shape the page has.
import type { AgentWaits } from "@githost/lib/causes";
import type { IconName } from "../components/icons";
import { approvedBut, type ChecksState } from "./approved-words.ts";
import { ableTo, isGone, type Takers } from "./cant-act.ts";
import { authorMove, draftMove, names, type WaitingOn } from "./collab.ts";
import { ordinal } from "./format.ts";

/** An agent in a sentence goes by its own name: "runner-cloud", never "githost/runner-cloud". */
const bare = (login: string): string => login.slice(login.indexOf("/") + 1);

export type WaitTone = "author" | "reviewers" | "merger" | "bad";

export interface Wait {
  text: string;
  tone: WaitTone;
  icon: IconName;
  /** The viewer's own move: the row's sentence carries weight. */
  mine: boolean;
  /** A failing required check that puts it on its author, linked to its run when it can be. */
  check: { name: string; url: string | null } | null;
}

export interface WaitInput {
  open: boolean;
  /** Who opened it, by full login: what's compared with `me`. */
  author: string;
  /** Who opened it as a sentence names it (an agent by its bare name: sentenceName); `author` when
   *  not given. Only ever shown, never compared. */
  authorShown?: string | undefined;
  base: string;
  waitingOn: WaitingOn | undefined;
  /** A draft: its author's to mark ready, before anyone else's move. The API's waiting_on says
   *  author for a draft too; this says which of the author's moves it is. */
  draft?: boolean | undefined;
  /** Known to conflict with its base. */
  conflict: boolean;
  /** Its place in its base's merge queue, when it's in one. */
  queued: number | null;
  failing: readonly { name: string; required: boolean; url?: string | null }[];
  /** Its head's checks rolled up, required or not. */
  checks?: ChecksState | null | undefined;
  /** The viewer's name, signed in. */
  me: string | undefined;
  /** Whose repository it's in, by login, as the address may spell it: approved, it's as much theirs to merge as its approvers', as Home says (githost#1197). */
  repoOwner?: string | undefined;
  /** The viewer may review in its repository. */
  canReview: boolean;
  /** The viewer may merge in its repository; where the list doesn't say, absent. */
  mayMerge?: boolean | undefined;
  /** Whose it is where its author is gone (cant-act.ts). */
  takers?: Takers;
  /** Their review was asked for and isn't given, whoever spoke last; where the list doesn't say, absent. */
  asked?: boolean;
}

/**
 * An approved pull request is the viewer's to merge though they aren't among those named: it's theirs, it's in their
 * repository, or only agents are named and they're a person who may. An organization's agents answer to one such person,
 * whom Home tells that it's ready (githost#1197, githost#1207). The page and the lists ask this, so that all say the same.
 */
export const alsoTheirsToMerge = (p: {
  readonly me: string;
  readonly author: string;
  readonly repoOwner: string | undefined;
  readonly named: readonly string[];
  readonly mayMerge: boolean;
}): boolean =>
  p.me.toLowerCase() === p.repoOwner?.toLowerCase() ||
  (p.mayMerge &&
    (p.me === p.author ||
      (!p.me.includes("/") && p.named.every((l) => l.includes("/")))));

const safe = (url: string | null | undefined): string | null =>
  url !== null &&
  url !== undefined &&
  (url.startsWith("/") || /^https?:\/\//.test(url))
    ? url
    : null;

/**
 * A draft's row: whose it is to finish, or, to its author, theirs to mark ready.
 * `author` is the full login, compared with `me`; `shown` is how the sentence names them.
 */
export function draftWait(
  author: string,
  me: string | undefined,
  shown: string = author,
  why?: AgentWaits["why"],
  takers?: Takers,
): Wait {
  const mine = me === author;
  return {
    text: mine
      ? "Your draft: mark it ready for review"
      : draftMove(shown, why, takers),
    tone: isGone(why) ? "bad" : "author",
    icon: isGone(why) ? "alert" : "git-pull-request-draft",
    mine,
    check: null,
  };
}

/** Whose move it is, or null when it's no one's (closed, merged, or nobody). */
export function waitOf(p: WaitInput): Wait | null {
  if (!p.open) return null;
  const shown = p.authorShown ?? p.author;
  const w = p.waitingOn;
  const cant = w?.cant ?? [];
  /** Its author can't act: whatever is theirs to do is somebody else's. */
  const why = cant.find((c) => c.login === p.author)?.why;
  // Already on its way: where it stands in its base's merge queue, before anyone's move.
  if (p.queued !== null)
    return {
      text: `In the merge queue · ${ordinal(p.queued)}`,
      tone: "merger",
      icon: "git-merge",
      mine: false,
      check: null,
    };
  // A draft waits on its author marking it ready, whatever else it waits on.
  if (p.draft === true) return draftWait(p.author, p.me, shown, why, p.takers);
  // Conflicts with the base are the author's move first, whatever the reviews say.
  if (p.conflict)
    return {
      text: authorMove(shown, p.base, true, why, p.takers),
      tone: "bad",
      icon: "x-circle",
      mine: false,
      check: null,
    };
  if (w === null || w === undefined || w.kind === "nobody") return null;
  if (w.kind === "author") {
    // Why: a failing required check names itself; else it's the author's move.
    const f = p.failing.find((c) => c.required);
    if (f !== undefined)
      return {
        text: "",
        tone: "bad",
        icon: "x-circle",
        mine: false,
        check: { name: f.name, url: safe(f.url) },
      };
    // Commenting isn't reviewing: what was asked of them is still theirs to give.
    if (p.asked === true)
      return {
        text: "Review requested from you",
        tone: "reviewers",
        icon: "eye",
        mine: true,
        check: null,
      };
    return {
      text: authorMove(shown, p.base, false, why, p.takers),
      tone: isGone(why) ? "bad" : "author",
      icon: isGone(why) ? "alert" : "pencil",
      mine: false,
      check: null,
    };
  }
  const me = p.me;
  const teams = w.teams ?? [];
  // As the pull request page's Next band says it: named, or open to anyone who may review and didn't write it.
  // Requested of them by name, it says so; open to anyone, it is ready for review (PRINCIPLES.md), never
  // "requested" when nobody asked.
  if (
    w.kind === "reviewers" &&
    me !== undefined &&
    (w.logins.includes(me) ||
      (w.logins.length === 0 && p.canReview && p.author !== me))
  )
    return {
      text: w.logins.includes(me)
        ? "Review requested from you"
        : teams.length > 0
          ? `Ready for ${names([...teams])} to review`
          : "Ready for review",
      tone: "reviewers",
      icon: "eye",
      mine: true,
      check: null,
    };
  // Approved over a check that failed, or hasn't finished, isn't ready, though no rule here may require it.
  const but = w.kind === "merger" ? approvedBut(p.checks) : null;
  if (but !== null)
    return {
      text: but,
      tone: p.checks === "failing" ? "bad" : "author",
      icon: p.checks === "failing" ? "x-circle" : "clock",
      mine: false,
      check: null,
    };
  if (
    w.kind === "merger" &&
    me !== undefined &&
    (w.logins.includes(me) ||
      alsoTheirsToMerge({
        me,
        author: p.author,
        repoOwner: p.repoOwner,
        named: w.logins,
        mayMerge: p.mayMerge === true,
      }))
  )
    return {
      text: "You can merge",
      tone: "merger",
      icon: "git-merge",
      mine: true,
      check: null,
    };
  const todo = w.kind === "reviewers" ? "review this" : "merge this";
  const able = ableTo(w.logins, cant, bare, todo);
  if (w.kind === "reviewers")
    return {
      // A team asked can still review it when every person asked is gone.
      text:
        teams.length > 0
          ? `Ready for ${names([...able.logins.map(bare), ...teams])} to review`
          : (able.nobody ??
            (able.logins.length > 0
              ? `Ready for ${names(able.logins.map(bare))} to review`
              : "Ready for review")),
      tone: "reviewers",
      icon: "eye",
      mine: false,
      check: null,
    };
  return {
    // Whoever may write here can merge it, so approvers who are gone leave it simply ready.
    text:
      able.logins.length > 0
        ? `Ready for ${names(able.logins.map(bare))} to merge`
        : "Ready to merge",
    tone: "merger",
    icon: "git-merge",
    mine: false,
    check: null,
  };
}

// The form posts that issue and pull request pages share: comment, react, close / reopen, edit
// the title and text, labels, assignees, milestone. Each page posts back to itself, then
// redirects (303) with `done=` or `failed=` so a reload never repeats an action.
import { changedOf, changeSaid } from "./form-changes";
import { saidAt } from "./flash";
import { reviewSaid } from "./earlier-review";
import { notAllowed, refusedByMod, refusedByRule } from "./rule-words";
import { saidOnOneLine } from "./repo/said-by-mod";
import { ENGINE_CUT_TYPE } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "./api";
import { titleAndBody, untouched, wasOf } from "./edit-conflict";
import { formText } from "./form";
import { tickOf } from "./merge-asks";
import { ordinal } from "./format";
import { RESTORE_WINDOW_DAYS } from "./restore";
import { sendIdOf } from "./sent";
import type { LockReason, ReactionContent } from "./collab";
import { LOCK_REASONS, REACTIONS, names, teamsSaid } from "./collab";

export type Outcome = {
  done: string;
  /** Why the rest of it wasn't done, when `done` is only a part: a comment posted, its close refused. */
  failed?: string | undefined;
  anchor?: string | undefined;
  /** What it took away and can be restored from its history (a discarded review: `pending/<id>`). */
  restore?: string | undefined;
};

/** What a reaction is on, as the forms name it. */
export type ReactTarget =
  | { issue: string }
  | { comment: string }
  | { reviewComment: string };

/** An issue edit as the forms make it: people by login, labels by name. */
export interface IssueUpdate {
  title?: string | undefined;
  body?: string | undefined;
  /** What the form showed before it was edited (lib/edit-conflict.ts): refused if it changed since. */
  title_was?: string | undefined;
  body_was?: string | undefined;
  state?: "open" | "closed" | undefined;
  state_reason?: "completed" | "not_planned" | undefined;
  labels?: readonly string[] | undefined;
  /** The labels its form was drawn with: only what changed of them is done (githost#1170). */
  labels_was?: readonly string[] | undefined;
  assignees?: readonly string[] | undefined;
  assignees_was?: readonly string[] | undefined;
  milestone?: number | null | undefined;
  /** Its issue type by name; null takes it off. */
  type?: string | null | undefined;
}

/** A list a form carries as JSON (`listed`'s other half is JSON.stringify); a 422 for anything else. */
function listed(json: string): readonly string[] {
  if (json === "") return [];
  let read: unknown;
  try {
    read = JSON.parse(json);
  } catch {
    read = undefined;
  }
  if (Array.isArray(read) && read.every((x) => typeof x === "string"))
    return read;
  throw new ApiError(422, "This form can't be read. Load the page again.");
}

/**
 * The writes the shared forms make on one issue or pull request's conversation: repo's issues
 * client (lib/repo/collab-writes.ts).
 */
export interface IssueWrites {
  /** A comment, made once for one `sendId` (lib/sent.ts). Who it mentions is read from its text; who wrote it decides how each agent hears it. */
  comment(body: string, sendId?: string): Promise<{ id: number }>;
  update(patch: IssueUpdate): Promise<void>;
  /** A conversation comment's new text (`was`: the text its edit began from), or null to delete it. */
  changeComment(
    entry: string,
    markdown: string | null,
    was?: string,
  ): Promise<void>;
  /** Pin a conversation comment to the top, or take it down. */
  pinComment(entry: string, pin: boolean): Promise<void>;
  /** The viewer's reaction, given (`on`) or taken back. Either is done when it was so already. */
  react(
    target: ReactTarget,
    content: ReactionContent,
    on: boolean,
  ): Promise<void>;
  /** The viewer subscribes to it (Subscribe), or unsubscribes (docs/using/notifications.md#subscriptions). */
  subscribe(on: boolean): Promise<void>;
  /** Lock the conversation, with GitHub's reason or none, so only those with write access comment; or unlock it (`reason` undefined). */
  lock(on: boolean, reason?: LockReason | null): Promise<void>;
  /**
   * Make it a sub-issue of `to` (moving it from any parent it has), or take it from `from`, the
   * parent the page showed, with `to` null.
   */
  setParent(to: number | null, from: number | null): Promise<void>;
  /**
   * The unticked checklist line `item`, as written, made an issue of its own and this one's last
   * sub-issue, the line then naming it. `refused` says why it couldn't be a sub-issue, else null.
   */
  promote(item: string): Promise<{ number: number; refused: string | null }>;
  /** Tick, or untick, a box of the description. False where no box says `text` any more, or which is meant can't be told. */
  tick(
    box: { readonly line: number; readonly text: string },
    done: boolean,
  ): Promise<boolean>;
  /** Say that issue `other` blocks this one, or that this one blocks it; or, with `on` false, no longer. */
  changeDependency(
    side: "blocked_by" | "blocking",
    other: number,
    on: boolean,
  ): Promise<void>;
  /**
   * The repository's issues, other than this one, whose titles hold `words` (the last may be the
   * start of one), most recently updated first: at most `limit`.
   */
  issuesTitled(words: string, limit: number): Promise<TitledIssue[]>;
}

/** A review verdict, as the forms and GitHub name them. */
export type Verdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

/** A comment on one line of a pull request's diff, as the forms make it. */
export interface LineComment {
  body: string;
  path: string;
  /** The line it's on, or null for the whole file. */
  line: number | null;
  side: "LEFT" | "RIGHT";
  /** The head it was written against, when the form says. */
  head?: string | undefined;
}

/** Where a review isn't on the newest commit: the commit it's on, and what's been pushed since, in words. */
export interface Earlier {
  readonly at: string;
  readonly since: string;
}

/** Whose reviews a form asks for or withdraws: people and agents by login, and teams by id. */
export interface Reviewers {
  readonly people: readonly string[];
  readonly teams: readonly number[];
}

/** The team ids a form's `field`s name. */
const teamsIn = (form: FormData, field: string): number[] =>
  form
    .getAll(field)
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n > 0);

/** People and agents alone. */
const people = (logins: readonly string[]): Reviewers => ({
  people: logins,
  teams: [],
});

/**
 * The writes the pull request forms make (pullAction): reviews and line comments, the merge
 * and its queue, on repo's clients (lib/repo/pull-writes.ts). People are named by login; ids
 * are as the forms post them.
 */
export interface PullWrites {
  /**
   * GitHub's review requests (requested_reviewers): request `add`, then withdraw `remove`'s, so a refused
   * request leaves who was asked as it was. `asked`: what the teams just asked are called, which whoever may ask
   * them may know. `people`: the logins of the rest just asked, in full, whatever was typed.
   */
  requestReviewers(
    add: Reviewers,
    remove: Reviewers,
  ): Promise<{
    readonly asked: readonly string[];
    readonly people: readonly string[];
  }>;
  /** A comment on its conversation, as issueAction's "comment" posts. */
  comment(body: string, sendId?: string): Promise<{ id: number }>;
  submitReview(r: {
    event: Verdict;
    body?: string | undefined;
    head?: string | undefined;
    /** The base branch the form's page showed. */
    base?: string | undefined;
    sendId?: string | undefined;
  }): Promise<{ id: number; earlier?: Earlier | undefined }>;
  /** The viewer's pending review (`draft`), submitted with this verdict. */
  submitPending(
    draft: number,
    r: {
      event: Verdict;
      body?: string | undefined;
      /** The base branch the form's page showed. */
      base?: string | undefined;
      sendId?: string | undefined;
    },
  ): Promise<{
    id: number;
    /** Who its summary and drafts named and weren't told, in words (bodies.ts leftOutNotice). */
    leftOut?: string | undefined;
    earlier?: Earlier | undefined;
  }>;
  /** A line comment into the viewer's pending review, which it starts where there's none. */
  addPending(c: LineComment, sendId?: string): Promise<void>;
  discardPending(draft: string): Promise<void>;
  /** An edit's `was` is the text it began from: refused if that changed since. */
  editPending(comment: string, body: string, was?: string): Promise<void>;
  deletePending(comment: string): Promise<void>;
  lineComment(c: LineComment, sendId?: string): Promise<{ id: number }>;
  reply(
    comment: string,
    body: string,
    sendId?: string,
  ): Promise<{ id: number }>;
  editLine(comment: string, body: string, was?: string): Promise<void>;
  deleteLine(comment: string): Promise<void>;
  editReview(review: string, body: string, was?: string): Promise<void>;
  /** `inFork`: the commit is in the fork the head is in, and the pull request follows it in a moment. */
  applySuggestion(comment: string): Promise<{ sha: string; inFork: boolean }>;
  /** Resolve or unresolve the thread `comment` is in. */
  resolve(comment: string, resolved: boolean): Promise<void>;
  merge(m: {
    method: (typeof METHODS)[number];
    title?: string | undefined;
    message?: string | undefined;
    sha?: string | undefined;
    /** Skip what the viewer may of the base's rule. Otherwise it's refused if anything isn't met. */
    bypass: boolean;
  }): Promise<{
    sha: string;
    /** Somebody had merged it already, perhaps the same press sent twice: the base's short name. */
    already?: string | undefined;
  }>;
  /** The base branch's name, to say where a merge went. */
  baseRef(): Promise<string>;
  /** Into the base's merge queue now; null when it isn't ready yet (repo's 422). */
  enqueue(
    head: string | undefined,
  ): Promise<{ base: string; position: number } | null>;
  /** Auto-merge on: it joins the queue once it's ready. */
  mergeWhenReady(): Promise<{ base: string }>;
  setDraft(draft: boolean): Promise<void>;
  /** Whether the base's maintainers may push to a fork's branch; refused where that would give nobody anything. */
  allowMaintainers(allow: boolean): Promise<void>;
  /** The base's latest commits into the head branch; refused when `head` is no longer its tip. */
  updateBranch(u: {
    method: "merge" | "rebase";
    head?: string | undefined;
  }): Promise<{ inFork: boolean }>;
  /** Out of the queue (`queued`), or auto-merge off. */
  dequeue(queued: boolean): Promise<void>;
  /** Deletes the merged pull's head branch, by name; refused when it isn't done with (Merge.MergeBox.doneWith). */
  deleteHead(): Promise<string>;
}

/** Said after a commit to a fork's branch: the fork tells the pull request of it after the write. */
const FOLLOWS =
  "The pull request takes it in a moment: reload if this page doesn't show it yet.";

/**
 * Close or reopen, after the comment sent with it was posted: a refusal then says the comment is
 * there, so nobody sends it again. With no comment, the refusal is the form's, thrown as ever.
 */
async function stateAfter(
  comment: string,
  change: () => Promise<unknown>,
): Promise<Outcome | null> {
  try {
    await change();
    return null;
  } catch (e) {
    if (comment === "") throw e;
    return {
      done: "Commented.",
      failed: `Your comment was posted, but the rest wasn't done: ${failure(e)}`,
    };
  }
}

/** Run one shared action on issue (or pull request) `n`. Returns null if `action` isn't one of them. */
export async function issueAction(
  w: IssueWrites,
  form: FormData,
  noun: "issue" | "pull request",
): Promise<Outcome | null> {
  const action = formText(form, "action");
  const body = formText(form, "body").trim();
  switch (action) {
    case "comment": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const c = await w.comment(body, sendIdOf(form));
      // Posted by the merge box's "Ask … to rebase": back to where it was pressed.
      return {
        done: COMMENT_POSTED,
        anchor:
          formText(form, "at") === "merge" ? "merge" : `issuecomment-${c.id}`,
      };
    }
    case "close":
    case "close-not-planned": {
      const reason =
        action === "close-not-planned" ||
        formText(form, "reason") === "not_planned"
          ? "not_planned"
          : "completed";
      if (body !== "") await w.comment(body, sendIdOf(form));
      const failed = await stateAfter(body, () =>
        w.update({
          state: "closed",
          ...(noun === "issue" ? { state_reason: reason } : {}),
        }),
      );
      if (failed !== null) return failed;
      return {
        done:
          noun === "issue"
            ? reason === "not_planned"
              ? "Closed as not planned."
              : "Closed as completed."
            : "Closed without merging.",
      };
    }
    // The sidebar's Lock conversation (components/collab/SideLock.astro), for triage.
    case "lock": {
      const r = formText(form, "reason");
      const reason = LOCK_REASONS.find((x) => x === r) ?? null;
      await w.lock(true, reason);
      return { done: "Locked the conversation." };
    }
    case "unlock": {
      await w.lock(false);
      return { done: "Unlocked the conversation." };
    }
    case "reopen": {
      if (body !== "") await w.comment(body, sendIdOf(form));
      const failed = await stateAfter(body, () => w.update({ state: "open" }));
      if (failed !== null) return failed;
      return { done: "Reopened." };
    }
    // A comment's Edit and Delete (Comment's ⋯ menu): through the conversation.
    case "edit-comment":
    case "delete-comment": {
      // A pull request's conversation comments are its issue's: the same database rows.
      const entry = formText(form, "entry");
      const text = formText(form, "markdown").trim();
      if (action === "edit-comment" && text === "")
        throw new ApiError(422, "A comment needs some text.");
      if (action === "delete-comment") await w.changeComment(entry, null);
      else if (!untouched(form, "markdown"))
        await w.changeComment(entry, text, wasOf(form, "markdown"));
      return action === "edit-comment"
        ? { done: "Comment updated.", anchor: `issuecomment-${entry}` }
        : { done: "Comment deleted." };
    }
    // The same menu's Pin and Unpin.
    case "pin-comment":
    case "unpin-comment": {
      const entry = formText(form, "entry");
      const pin = action === "pin-comment";
      await w.pinComment(entry, pin);
      return pin
        ? { done: "Pinned to the top.", anchor: `pinned-${entry}` }
        : { done: "Unpinned." };
    }
    case "promote": {
      const item = formText(form, "item").trim();
      const made = await w.promote(item);
      return {
        done:
          made.refused === null
            ? `Made “${item}” sub-issue #${made.number}.`
            : `Made “${item}” issue #${made.number}. It isn't a sub-issue of this one: ${made.refused}.`,
      };
    }
    case "edit": {
      const title = formText(form, "title").trim();
      if (title === "") throw new ApiError(422, "The title can't be empty.");
      const patch = titleAndBody(form);
      if (Object.keys(patch).length > 0) await w.update(patch);
      return { done: "Saved." };
    }
    case "tick": {
      const box = tickOf(formText(form, "tick"));
      if (box === undefined) throw new ApiError(422, "Nothing to tick.");
      const ticked = await w.tick(box, box.done);
      // Pressed in the description itself, or by the merge button.
      const inBody = formText(form, "at") === "body";
      if (!ticked)
        return {
          done: "",
          failed:
            "That line of the description has changed since, so nothing was ticked. This is how it stands now.",
          // The page's top says it, right over the description.
          ...(inBody ? {} : { anchor: "merge" }),
        };
      return { done: "", anchor: inBody ? "issue-body" : "merge" };
    }
    case "react": {
      // One the viewer gave is drawn pressed, and its button says to take it back (Reactions.astro).
      const said = formText(form, "content");
      const on = !said.startsWith("off:");
      const content = (on ? said : said.slice(4)) as ReactionContent;
      if (!REACTIONS.some((r) => r.content === content))
        throw new ApiError(422, "Unknown reaction.");
      const [kind, id] = formText(form, "target").split(":");
      if (id === undefined || id === "")
        throw new ApiError(422, "Nothing to react to.");
      await w.react(
        kind === "comment"
          ? { comment: id }
          : kind === "review-comment"
            ? { reviewComment: id }
            : { issue: id },
        content,
        on,
      );
      const anchor = formText(form, "anchor");
      return {
        done: on ? "Reaction added." : "Reaction removed.",
        ...(/^[\w-]+$/.test(anchor) ? { anchor } : {}),
      };
    }
    case "labels": {
      const labels = form.getAll("label").map(String).filter(Boolean);
      const extra = formText(form, "new_label").trim();
      if (extra !== "" && !labels.includes(extra)) labels.push(extra);
      const was = listed(formText(form, "labels_was"));
      const { added, gone } = changedOf(was, labels);
      if (added.length + gone.length > 0)
        await w.update({ labels, labels_was: was });
      return {
        done: changeSaid(
          { added, gone },
          ["Added", "Took off"],
          "You changed no labels.",
        ),
      };
    }
    case "assignees": {
      const assignees = form.getAll("assignee").map(String).filter(Boolean);
      const was = listed(formText(form, "assignees_was"));
      const { added, gone } = changedOf(was, assignees);
      if (added.length + gone.length > 0)
        await w.update({ assignees, assignees_was: was });
      return {
        done: changeSaid(
          { added, gone },
          ["Assigned to", "Unassigned"],
          "You didn't change who's assigned.",
        ),
      };
    }
    // Subscribe and Unsubscribe in the sidebar (components/collab/SideSubscribe.astro).
    case "subscribe":
    case "unsubscribe": {
      await w.subscribe(action === "subscribe");
      // The sidebar says what it means now; the flash only confirms it.
      return {
        done: action === "subscribe" ? "Subscribed." : "Unsubscribed.",
        anchor: "side-notify",
      };
    }
    case "milestone": {
      const m = formText(form, "milestone");
      await w.update({
        milestone: m !== "" ? Number(m) : null,
      });
      return { done: m !== "" ? "Milestone set." : "Milestone removed." };
    }
    case "parent": {
      // Like a dependency: a choice among titles (`pick`), a number, or words from a title. Empty removes it.
      const pick = formText(form, "pick");
      const typed = (pick !== "" ? pick : formText(form, "parent")).trim();
      const raw =
        typed === ""
          ? ""
          : /^#?\d+$/.test(typed)
            ? typed.replace(/^#/, "")
            : await titled(w, typed);
      const was = formText(form, "from");
      if (raw !== "" && !/^[1-9]\d{0,15}$/.test(raw))
        throw new ApiError(422, NAME_AN_ISSUE);
      const from = /^[1-9]\d{0,15}$/.test(was) ? Number(was) : null;
      if (raw === "" && from === null) return { done: "It has no parent." };
      await w.setParent(raw === "" ? null : Number(raw), from);
      return {
        done:
          raw === ""
            ? "Removed from its parent."
            : `Now a sub-issue of #${raw}.`,
      };
    }
    case "dependency": {
      // A choice among titles (`pick`) or what was typed: a number, or words from a title.
      const pick = formText(form, "pick");
      const typed = (pick !== "" ? pick : formText(form, "issue")).trim();
      const side =
        formText(form, "side") === "blocking" ? "blocking" : "blocked_by";
      const on = formText(form, "off") === "";
      const raw = /^#?\d+$/.test(typed)
        ? typed.replace(/^#/, "")
        : on && typed !== ""
          ? await titled(w, typed)
          : "";
      if (!/^[1-9]\d{0,15}$/.test(raw)) throw new ApiError(422, NAME_AN_ISSUE);
      await w.changeDependency(side, Number(raw), on);
      return {
        done: `${on ? "Marked as" : "No longer"} ${side === "blocking" ? "blocking" : "blocked by"} #${raw}.`,
      };
    }
    case "type": {
      const t = formText(form, "type");
      await w.update({ type: t !== "" ? t : null });
      return { done: t !== "" ? `Type set: ${t}.` : "Type removed." };
    }
    default:
      return null;
  }
}

const METHODS = ["merge", "squash", "rebase"] as const;

/**
 * The pull request actions: review (comment, approve, request changes), merge with a method,
 * line comments, replies, applying a suggestion. Also the action names the Overview
 * posts (approve, reject, verdict, merge). Returns null if `action` isn't one of them.
 */
export async function pullAction(
  w: PullWrites,
  form: FormData,
): Promise<Outcome | null> {
  let action = formText(form, "action");
  const body = formText(form, "body").trim();
  let event = formText(form, "event").toUpperCase();
  if (action === "approve") {
    action = "review";
    event = "APPROVE";
  }
  if (action === "reject") {
    action = "review";
    event = "REQUEST_CHANGES";
  }
  if (action === "verdict") {
    action = "review";
    event =
      formText(form, "verdict") === "reject" ? "REQUEST_CHANGES" : "APPROVE";
  }
  switch (action) {
    case "review": {
      // Ask someone: their review is requested, and the viewer's own request, if they had one, is
      // withdrawn. A request holds no words, so what they typed is their comment, once it's made.
      if (event === "ASK") {
        const to = formText(form, "reviewer").trim().replace(/^@/, "");
        if (to === "")
          throw new ApiError(
            422,
            "Name whose review to request: a user or an agent.",
          );
        const mine = formText(form, "handing_on");
        if (to.toLowerCase() === mine.toLowerCase())
          throw new ApiError(422, "Your review is already requested.");
        const { people: asked } = await w.requestReviewers(
          people([to]),
          people(mine !== "" ? [mine] : []),
        );
        const done =
          mine !== ""
            ? `Requested a review from ${names(asked)}. Your own request is withdrawn.`
            : `Requested a review from ${names(asked)}.`;
        if (body === "") return { done, anchor: "side-reviewers" };
        const c = await w.comment(body, sendIdOf(form));
        return { done, anchor: `issuecomment-${c.id}` };
      }
      if (
        event !== "APPROVE" &&
        event !== "REQUEST_CHANGES" &&
        event !== "COMMENT"
      )
        throw new ApiError(422, "Choose comment, approve or request changes.");
      if (event === "REQUEST_CHANGES" && body === "")
        throw new ApiError(
          422,
          "Requesting changes takes a note saying what to change.",
        );
      // Your pending review: submitted with this answer as one review, its line comments with it.
      const draft = Number(form.get("pending"));
      if (draft > 0) {
        const r = await w.submitPending(draft, {
          event,
          ...(body !== "" ? { body } : {}),
          base: formText(form, "base"),
          sendId: sendIdOf(form),
        });
        const sent = reviewSaid(
          event === "APPROVE"
            ? "Approved, with your review comments."
            : event === "REQUEST_CHANGES"
              ? "Review sent: the author sees your comments together."
              : "Review sent.",
          event,
          r.earlier,
        );
        return {
          done: r.leftOut === undefined ? sent : `${sent} ${r.leftOut}`,
          anchor: `pullrequestreview-${r.id}`,
        };
      }
      if (event === "COMMENT" && body === "")
        throw new ApiError(422, "A review comment needs some text.");
      const r = await w.submitReview({
        event,
        ...(body !== "" ? { body } : {}),
        head: formText(form, "head"),
        base: formText(form, "base"),
        sendId: sendIdOf(form),
      });
      return {
        done: reviewSaid(
          event === "APPROVE"
            ? "Approved."
            : event === "REQUEST_CHANGES"
              ? "Feedback sent. The author sees it in the conversation and its event feed."
              : "Review comment posted.",
          event,
          r.earlier,
        ),
        anchor: `pullrequestreview-${r.id}`,
      };
    }
    case "merge": {
      const m = formText(form, "method", "merge");
      const method = (METHODS as readonly string[]).includes(m)
        ? (m as (typeof METHODS)[number])
        : "merge";
      const title = formText(form, "commit_title").trim();
      const message = formText(form, "commit_message", body).trim();
      const r = await w.merge({
        method,
        ...(title !== "" ? { title } : {}),
        ...(message !== "" ? { message } : {}),
        sha: formText(form, "head"),
        bypass: formText(form, "bypass") === "1",
      });
      if (r.already !== undefined)
        return {
          done: `This was already merged into ${r.already} as ${r.sha.slice(0, 8)}.`,
          anchor: "merge",
        };
      // The Overview's quick merge doesn't say the base; ask (one call) to say where it went.
      const base = formText(form, "base");
      const into = base !== "" ? base : await w.baseRef().catch(() => "");
      const how =
        method === "squash"
          ? ", squashed into one commit"
          : method === "rebase"
            ? ", rebased"
            : "";
      return {
        done: `Merged${into !== "" ? ` into ${into}` : ""} as ${r.sha.slice(0, 8)}${how}.`,
        anchor: "merge",
      };
    }
    case "enqueue": {
      // "Merge when ready" (a merge queue base): auto-merge on; the pull request joins the queue
      // as soon as it's ready, which may be at once.
      // Ready now: straight into line (enqueuePullRequest). Not yet (422, what's missing): auto-merge,
      // which puts it in line once it is.
      const entry = await w.enqueue(formText(form, "head"));
      if (entry !== null)
        return {
          done: `Added to the ${entry.base} merge queue, ${ordinal(entry.position)} in line.`,
          anchor: "merge",
        };
      const p = await w.mergeWhenReady();
      return {
        done: `It joins the ${p.base} merge queue once it's ready.`,
        anchor: "merge",
      };
    }
    // The sidebar's Reviewers: Apply (who's ticked is asked; who was asked and isn't, withdrawn),
    // or one person's Withdraw or Re-request.
    case "reviewers": {
      const ticked = new Set(
        form.getAll("reviewer").map(String).filter(Boolean),
      );
      const was = new Set(form.getAll("requested").map(String).filter(Boolean));
      const add = [...ticked].filter((l) => !was.has(l));
      const remove = [...was].filter((l) => !ticked.has(l));
      const tickedTeams = teamsIn(form, "team");
      const wasTeams = teamsIn(form, "requested_team");
      const addTeams = tickedTeams.filter((t) => !wasTeams.includes(t));
      const removeTeams = wasTeams.filter((t) => !tickedTeams.includes(t));
      if (
        add.length + addTeams.length + remove.length + removeTeams.length ===
        0
      )
        return { done: "Reviewers unchanged.", anchor: "side-reviewers" };
      const { asked } = await w.requestReviewers(
        { people: add, teams: addTeams },
        { people: remove, teams: removeTeams },
      );
      const adding = [...add, ...asked];
      const removing = [
        ...remove,
        ...teamsSaid(removeTeams.map((id) => ({ id, named: undefined }))),
      ];
      return {
        done: [
          adding.length > 0 ? `Requested a review from ${names(adding)}.` : "",
          removing.length > 0
            ? `Withdrew the request from ${names(removing)}.`
            : "",
        ]
          .filter(Boolean)
          .join(" "),
        anchor: "side-reviewers",
      };
    }
    case "withdraw_team": {
      const team = Number(formText(form, "team"));
      if (!Number.isSafeInteger(team) || team <= 0)
        throw new ApiError(422, "Name the team whose request to withdraw.");
      await w.requestReviewers(people([]), { people: [], teams: [team] });
      return {
        done: "Withdrew the request from the team.",
        anchor: "side-reviewers",
      };
    }
    case "request_review": {
      const who = formText(form, "reviewer").trim().replace(/^@/, "");
      if (who === "") throw new ApiError(422, "Name whose review to request.");
      const withdraw = formText(form, "mode") === "withdraw";
      const { people: asked } = await w.requestReviewers(
        people(withdraw ? [] : [who]),
        people(withdraw ? [who] : []),
      );
      return {
        done: withdraw
          ? `Withdrew the request from ${who}.`
          : `Requested a review from ${names(asked)}.`,
        anchor: "side-reviewers",
      };
    }
    case "ready":
    case "draft": {
      const draft = action === "draft";
      await w.setDraft(draft);
      return {
        done: draft ? "Converted to draft." : "Marked ready for review.",
        anchor: "merge",
      };
    }
    case "maintainers": {
      const allow = formText(form, "allow") === "1";
      await w.allowMaintainers(allow);
      return {
        done: allow
          ? "Maintainers can push to this branch."
          : "Maintainers can no longer push to this branch.",
        anchor: "side-maintainers",
      };
    }
    case "update-branch": {
      const method = formText(form, "method") === "rebase" ? "rebase" : "merge";
      const { inFork } = await w.updateBranch({
        method,
        head: formText(form, "head"),
      });
      return {
        done:
          (method === "rebase"
            ? "Branch updated: its commits are rebased onto the base branch."
            : "Branch updated: the base branch is merged into it.") +
          (inFork ? " " + FOLLOWS : ""),
        anchor: "merge",
      };
    }
    case "delete-branch": {
      const branch = await w.deleteHead();
      return {
        done: `Deleted ${branch}. It can be restored from Branches for ${RESTORE_WINDOW_DAYS} days.`,
        anchor: "merge",
      };
    }
    case "dequeue": {
      const queued = formText(form, "queued") === "1";
      await w.dequeue(queued);
      return {
        done: queued
          ? "Removed from the merge queue."
          : "Merging is off. It won't merge by itself.",
        anchor: "merge",
      };
    }
    case "line-comment": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const path = formText(form, "path");
      const whole = formText(form, "subject") === "file";
      const line = whole ? null : Number(form.get("line"));
      const side = formText(form, "side") === "LEFT" ? "LEFT" : "RIGHT";
      if (path === "" || (line !== null && !(line > 0)))
        throw new ApiError(422, "Choose a line or a file to comment on.");
      // Its name is enough: the notice is on the page that shows where it is.
      const file = path.slice(path.lastIndexOf("/") + 1);
      const on = line === null ? file : `${file}:${line}`;
      const one: LineComment = {
        body,
        path,
        line,
        side,
        head: formText(form, "head"),
      };
      // "Start a review" / "Add review comment": into your pending review, seen by you alone
      // until you submit it.
      if (formText(form, "mode") === "review") {
        await w.addPending(one, sendIdOf(form));
        return {
          done: `Added to your review: ${on}. Only you see it until you finish your review.`,
          anchor: "review",
        };
      }
      const c = await w.lineComment(one, sendIdOf(form));
      return {
        done: `Commented on ${on}.`,
        anchor: `discussion_r${c.id}`,
      };
    }
    case "pending-edit": {
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      if (!untouched(form, "body"))
        await w.editPending(id, body, wasOf(form, "body"));
      return { done: "Pending comment updated.", anchor: `discussion_r${id}` };
    }
    case "line-edit": {
      // A posted line comment, edited in place (its author, or anyone who may triage).
      if (body === "") throw new ApiError(422, "A comment needs some text.");
      const id = formText(form, "comment");
      if (!untouched(form, "body"))
        await w.editLine(id, body, wasOf(form, "body"));
      return { done: "Comment updated.", anchor: `discussion_r${id}` };
    }
    case "edit-review": {
      // A submitted review's body, by its author: GitHub keeps no way to delete one.
      const text = formText(form, "markdown").trim();
      if (text === "")
        throw new ApiError(422, "A review's comment needs some text.");
      const id = formText(form, "entry");
      if (!untouched(form, "markdown"))
        await w.editReview(id, text, wasOf(form, "markdown"));
      return { done: "Review updated.", anchor: `pullrequestreview-${id}` };
    }
    case "line-delete": {
      await w.deleteLine(formText(form, "comment"));
      return { done: "Comment deleted." };
    }
    case "pending-delete": {
      await w.deletePending(formText(form, "comment"));
      return { done: "Pending comment deleted.", anchor: "review" };
    }
    case "discard-review": {
      const pending = formText(form, "pending");
      await w.discardPending(pending);
      return {
        done: "Review discarded, and nobody saw it. It's kept in its history for 90 days, for you to restore.",
        ...(/^[1-9][0-9]*$/.test(pending)
          ? { restore: "pending/" + pending }
          : {}),
      };
    }
    case "reply": {
      if (body === "") throw new ApiError(422, "A reply needs some text.");
      const id = formText(form, "comment");
      const c = await w.reply(id, body, sendIdOf(form));
      return { done: "Reply posted.", anchor: `discussion_r${c.id}` };
    }
    case "resolve":
    case "unresolve": {
      const id = formText(form, "comment");
      await w.resolve(id, action === "resolve");
      return {
        done:
          action === "resolve"
            ? "Conversation resolved."
            : "Conversation unresolved.",
        anchor: `thread-${id}`,
      };
    }
    case "apply": {
      const id = formText(form, "comment");
      const r = await w.applySuggestion(id);
      return {
        done:
          `Suggestion applied as ${r.sha.slice(0, 8)}` +
          (r.inFork
            ? `, in the fork. ${FOLLOWS}`
            : ": the pull request has a new head."),
      };
    }
    default:
      return null;
  }
}

/** A refused merge, in words: conflicts listed, the base moving, the head moving. */
export function mergeFailure(e: unknown): string {
  const conflicts =
    e instanceof ApiError && Array.isArray(e.body.conflicts)
      ? e.body.conflicts.map(String)
      : e instanceof HttpError && "conflicts" in e && Array.isArray(e.conflicts)
        ? e.conflicts.map(String)
        : [];
  if (conflicts.length > 0)
    return `The merge has conflicts in ${conflicts.join(", ")}; the branch needs a rebase onto the base branch.`;
  const refused = e instanceof ApiError || e instanceof HttpError ? e : null;
  if (
    refused !== null &&
    refused.status === 409 &&
    /head/i.test(refused.message)
  )
    return "A new revision was pushed while you were looking. Review the new head, then merge.";
  if (refused !== null && refused.status === 409)
    return "The base branch moved while merging. Try again.";
  // The merge is the branch's only once the engine has answered, so this one surely isn't.
  if (e instanceof HttpError && e.type === ENGINE_CUT_TYPE)
    return "This wasn't merged: githost's git engine stopped partway. Nothing changed. Merge it again.";
  return failure(e);
}

/** A user-facing sentence for a refused action. */
export function failure(e: unknown): string {
  // ApiError is web's own refusal; HttpError is the services' clients' (lib's), read alike.
  if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
  if (e.status >= 500) throw e;
  if (e.status === 403) {
    const byRule = refusedByRule(e.message);
    if (byRule !== undefined) return byRule;
    return notAllowed(e.message);
  }
  if (e.status === 404) return "It isn't there anymore, or you can't see it.";
  const byMod = refusedByMod(e.message);
  if (byMod !== undefined) return saidOnOneLine(byMod.words());
  return e.message.endsWith(".") ? e.message : `${e.message}.`;
}

/** An issue found by its title, to choose as a relationship. */
export interface TitledIssue {
  number: number;
  title: string;
  state: "open" | "closed";
}

/** The most issues offered when a relationship's words match several. */
export const TITLED_LISTED = 6;

/** Several issues, or none, hold the words typed for a relationship: the person chooses. */
export class TitleChoice extends ApiError {
  readonly words: string;
  readonly found: readonly TitledIssue[];
  constructor(words: string, found: readonly TitledIssue[]) {
    super(
      422,
      found.length === 0
        ? `No other issue here has “${words}” in its title.`
        : `Several issues here have “${words}” in their titles. Choose one:`,
    );
    this.words = words;
    this.found = found;
  }
}

/** The one issue whose title holds `words`, as its number; else a TitleChoice to choose from. */
async function titled(w: IssueWrites, words: string): Promise<string> {
  const found = await w.issuesTitled(words, TITLED_LISTED);
  const [only] = found;
  if (found.length === 1 && only !== undefined) return String(only.number);
  throw new TitleChoice(words, found);
}

/** What a relationship's field says when what was typed in it names no issue. */
const NAME_AN_ISSUE =
  "Name an issue by its number, like #12, or by words from its title.";

/** A relationship the issue page refused, to say beside the field it was typed in, with what was typed. */
export interface RefusedRelationship {
  /** Which field: the parent's, or a dependency's side. */
  side: "parent" | "blocked_by" | "blocking";
  typed: string;
  reason: string;
  /** When words matched several issues: those to choose from. */
  choices: readonly TitledIssue[];
}

/**
 * Whether a failed post was setting a relationship (Sidebar.astro's "Set parent", "Mark as blocked by"
 * or "Mark as blocking"), and if so what to say beside its field: a number that isn't an issue the viewer
 * can see is named. Null for anything else (taking one off, say), which the page reports as usual. A
 * server's own fault isn't the typing's.
 */
export function refusedRelationship(
  form: FormData,
  e: unknown,
): RefusedRelationship | null {
  const action = formText(form, "action");
  const parent = action === "parent";
  if ((!parent && action !== "dependency") || formText(form, "off") !== "")
    return null;
  const typed = formText(form, parent ? "parent" : "issue");
  if (parent && typed.trim() === "") return null;
  // failure() rethrows what isn't a refusal (a 5xx, a bug): that's not the typing's fault.
  const reason = e instanceof TitleChoice ? e.message : failure(e);
  const n = typed.trim().replace(/^#/, "");
  return {
    side: parent
      ? "parent"
      : formText(form, "side") === "blocking"
        ? "blocking"
        : "blocked_by",
    typed,
    choices: e instanceof TitleChoice ? e.found : [],
    reason:
      (e instanceof ApiError || e instanceof HttpError) &&
      e.status === 404 &&
      /^\d+$/.test(n)
        ? `There's no issue #${n} here that you can see.`
        : reason,
  };
}

/** A comment's outcome. Where it was the merge box's "Ask … to rebase", the box's "You asked …" says it instead. */
export const COMMENT_POSTED = "Comment posted.";

/** The actions whose forms are in the merge box. */
export const MERGE_BOX: ReadonlySet<string> = new Set([
  "merge",
  "enqueue",
  "dequeue",
  "ready",
  "update-branch",
  "delete-branch",
]);

/** The redirect after a post: back to `here` with the outcome, and to an anchor if given. */
export function after(
  here: string,
  r: {
    done?: string | undefined;
    failed?: string | undefined;
    anchor?: string | undefined;
    restore?: string | undefined;
  },
): string {
  const q = new URLSearchParams();
  const failed = r.failed ?? "";
  // Both when part of it was done: the banner says what failed, and the words aren't kept to send
  // again (lib/kept-words.ts), since they were saved.
  if (failed !== "") q.set("failed", failed);
  if (r.done !== undefined && r.done !== "") q.set("done", r.done);
  // The page's notice links its history (PullHeader).
  if (r.restore !== undefined) q.set("restore", r.restore);
  // What the merge box did, or wouldn't, is said in the merge box.
  // And a comment's address says which it is before the `#` too: Safari takes two that differ only after it for one page,
  // and then Back can't pass over the one a comment was sent from (lib/pass-over.ts).
  if (r.anchor !== undefined && saidAt(r.anchor)) q.set("at", r.anchor);
  const to =
    r.anchor !== undefined && (failed === "" || r.anchor === "merge")
      ? r.anchor
      : "";
  const sep = here.includes("?") ? "&" : "?";
  return `${here}${sep}${q}${to !== "" ? `#${to}` : ""}`;
}

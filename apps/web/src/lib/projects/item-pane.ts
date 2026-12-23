// A Project's item panel (GitHub's side panel, `?pane=issue&itemId=<id>` on the view's own address):
// the item read beside the view, and its writes. A draft is opened, edited (title and body) and
// converted to an issue in a repository (convertProjectV2DraftIssueItemToIssue) from here; an issue
// or pull request shows what the Project knows of it, and links to it.
//
// The panel's form posts to the item's own route (`…/projects/:n/items/:id`), one op each, and
// redirects (303) back to the view it came from with the panel open, so a reload never posts again.
// A write that's refused is answered with that view instead, the panel holding what was typed: a
// redirect would draw the stored draft over it. A draft someone else changed meanwhile is a refusal
// too, with theirs shown beside it; saving again replaces theirs.
//
// Bounds, in subrequests: the panel's read, beside the view's, is the item (1) and, for an issue or
// pull request, what it says now (1: the Project keeps no copy of its text) with its last comments
// (1, together), who wrote them (1), all of that as HTML (3 at most, one render) and, past ten
// comments, the issue for how many in all (1, beside the render); a view with the panel open drops a Load more's cell (its page). A write: the
// directory's number (1), then one PATCH (1), and one more when only something else about the item
// changed meanwhile; a convert also names the repository in the directory (1), then the convert (1).
// Refused, the view with its panel is read after it (3, and the text's 4 when the draft has become
// an issue meanwhile).

import { HttpError } from "@githost/lib/http-error";
import {
  accountsByLogins,
  agentsByLogins,
  assignable as directoryAssignable,
  repoByName,
  type Assignable,
} from "@githost/directory/read";
import type * as Projects from "@githost/repo/projects";
import * as ProjectsClient from "@githost/repo/projects-client";
import {
  contentFacts,
  type FramedItem,
  type GridRow,
} from "@githost/repo/projects";
import * as IssuesClient from "@githost/repo/issues-client";
import { authorIds } from "@githost/github-shapes/people";
import { kindOf } from "../collab";
import { authorOf, bodies, onRepo, people } from "../repo/collab";
import { repoIssueWrites } from "../repo/collab-writes";
import { titleAndBody } from "../edit-conflict";
import { ApiError } from "../api-error";
import { sendIdOf } from "../sent";
import type { Services } from "../services/request";
import {
  listed,
  ownOf,
  postedOf,
  saveItemFields,
  type Unsaved,
} from "./item-fields";
import { memberIds, orgMemberIds } from "../account/orgs";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";
import type { ViewHref } from "./view-href";

const ID = /^[1-9]\d{0,15}$/;

/** The item the address opens in the panel, or undefined for none. */
export function paneItem(url: URL): number | undefined {
  if (url.searchParams.get("pane") !== "issue") return undefined;
  const raw = url.searchParams.get("itemId") ?? "";
  return ID.test(raw) ? Number(raw) : undefined;
}

/** The view's address with item `itemId` open in the panel (its overrides kept, a Load more's cell not). */
export function paneHref(href: ViewHref, itemId: number): string {
  const at = href.with({});
  return `${at}${at.includes("?") ? "&" : "?"}pane=issue&itemId=${String(itemId)}`;
}

/** The address with the panel's parameters and a Load more's cell dropped: what a view draws beside the panel. */
export function withoutPane(url: URL): URL {
  const u = new URL(url);
  for (const k of ["pane", "itemId", "more", WHO_Q]) u.searchParams.delete(k);
  return u;
}

/** What the panel shows. */
export interface Pane extends FramedItem {
  /** What its issue or pull request says now; undefined for a draft, or when it can't be read. */
  readonly text: string | undefined;
  /** That as HTML; undefined when there's none, or it couldn't be rendered (the text is shown). */
  readonly html: string | undefined;
  /** Its last comments, oldest first; undefined for a draft, or when they can't be read. */
  readonly comments: readonly PaneComment[] | undefined;
  /** How many comments it has in all: more than `comments` holds when there are more than PANE_COMMENTS. */
  readonly commentCount: number;
}

/** One of an issue's comments, as the panel shows it. */
export interface PaneComment {
  readonly id: number;
  readonly login: string;
  readonly kind: ReturnType<typeof kindOf>;
  readonly at: number;
  readonly text: string;
  readonly html: string | undefined;
}

/** How many of its last comments the panel shows: the rest are on its own page. */
export const PANE_COMMENTS = 10;

/**
 * An issue's texts (its description, then its comments) as its own page shows them, references read
 * as its repository's, in one render. The panel opens without them: someone may read a repository's
 * issues and not its code, which renders them.
 */
async function rendered(
  s: Services,
  at: {
    readonly repoId: number;
    readonly owner: string;
    readonly repo: string;
  },
  texts: readonly (string | undefined)[],
): Promise<readonly (string | undefined)[]> {
  if (texts.every((t) => t === undefined || t.trim() === "")) return [];
  try {
    const full = `${at.owner}/${at.repo}`;
    return await bodies(
      s,
      { repoId: at.repoId, full },
      texts.map((t) => (t === undefined || t.trim() === "" ? undefined : t)),
    );
  } catch {
    return [];
  }
}

/** The panel's read: the item with the Project's fields; undefined when it isn't there. */
export async function readPane(
  s: Services,
  projectId: number,
  itemId: number,
): Promise<Pane | undefined> {
  try {
    const got = await onProject(s, "project item", (a) =>
      ProjectsClient.item(a, projectId, itemId),
    );
    const facts = contentFacts(got.item.content);
    if (facts === undefined)
      return {
        ...got,
        text: undefined,
        html: undefined,
        comments: undefined,
        commentCount: 0,
      };
    // Its text from the Project, and its last comments from its repository, together; a comment
    // the viewer can't read leaves the panel without them, not without the rest.
    const [texts, last] = await Promise.all([
      onProject(s, "project item text", (a) =>
        ProjectsClient.texts(a, projectId, [got.item]),
      ),
      onRepo(s, "repo issue comments", (a) =>
        IssuesClient.listLastComments(
          a,
          facts.repoId,
          facts.number,
          PANE_COMMENTS,
        ),
      ).catch((e: unknown) => {
        if (e instanceof HttpError && e.status < 500) return undefined;
        throw e;
      }),
    ]);
    const text = texts.get(itemId);
    const listed = last?.items ?? [];
    const who =
      listed.length === 0
        ? undefined
        : await people(
            s,
            listed.flatMap((c) => authorIds(c.author)),
          );
    // A full page has more before it, maybe: the issue says how many in all (1, only then).
    const [html, all] = await Promise.all([
      rendered(s, facts, [text, ...listed.map((c) => c.body)]),
      listed.length < PANE_COMMENTS
        ? Promise.resolve(listed.length)
        : onRepo(s, "repo issue", (a) =>
            IssuesClient.get(a, facts.repoId, facts.number),
          ).then(
            (i) => Math.max(i.comments, listed.length),
            () => listed.length,
          ),
    ]);
    const authors =
      who === undefined ? [] : listed.map((c) => authorOf(c.author, who));
    return {
      ...got,
      text,
      html: html[0],
      commentCount: all,
      comments:
        last === undefined
          ? undefined
          : listed.map((c, i) => ({
              id: c.commentId,
              login: authors[i]?.login ?? "ghost",
              kind: kindOf(authors[i]),
              at: c.createdAt,
              text: c.body,
              html: html[i + 1],
            })),
    };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** The repositories the view's items come from, as `owner/name`, for the convert's suggestions. */
export function reposOf(rows: readonly GridRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows)
    if (r.repo !== null) seen.add(`${r.repo.owner}/${r.repo.name}`);
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** The item route's path, which the panel's forms post to. */
export const itemAction = (base: string, itemId: number): string =>
  `${base}/items/${String(itemId)}`;

const MAX_TITLE = 256;
const MAX_BODY = 65536;

/** Where a write goes back to: the view it came from (`back`), only ever one of this Project's. */
function backTo(base: string, raw: string, itemId: number | undefined): URL {
  const fallback = new URL(base, "https://githost.invalid");
  let u: URL;
  try {
    u = new URL(raw, "https://githost.invalid");
  } catch {
    u = fallback;
  }
  if (u.origin !== fallback.origin || !u.pathname.startsWith(`${base}/views/`))
    u = fallback;
  for (const k of ["done", "failed"]) u.searchParams.delete(k);
  if (itemId === undefined) {
    u.searchParams.delete("pane");
    u.searchParams.delete("itemId");
  } else {
    u.searchParams.set("pane", "issue");
    u.searchParams.set("itemId", String(itemId));
  }
  return u;
}

const said = (u: URL, kind: "done" | "failed", text: string): string => {
  u.searchParams.set(kind, text);
  return u.pathname + u.search;
};

/** What the draft's form held when its write was refused. */
export interface Typed {
  readonly title: string;
  readonly body: string;
  readonly repo: string;
}

/** The address's filter of the people a draft's Assignees offers (components/MenuFilter.astro). */
export const WHO_Q = "who_q";

/** The most people a draft has, as an issue's assignees on GitHub (Projects.MAX_DRAFT_ASSIGNEES). */
const MAX_DRAFT_ASSIGNEES = 10;

/** Whom a draft's Assignees offers its writer, and whether some were left out. */
export interface Offered {
  readonly people: readonly Assignable[];
  /** Listed to the menu's bound, or an organization's members past their first page. */
  readonly more: boolean;
}

/**
 * Whom a writer may assign a draft to, whose login starts with `q`: a person's Project's owner, the
 * people and agents with a role on it, and an organization's members (their first page by login),
 * named by the directory, which leaves out whoever is gone. Undefined for someone who can't write it.
 * Bounds, in subrequests: the Project (1), the organization's members (1, an organization's Project,
 * as a member reads them; none for anyone else) and the directory (1).
 */
export async function draftOffered(
  s: Services,
  projectId: number,
  q: string,
): Promise<Offered | undefined> {
  let got: Projects.AssignableAnswer;
  try {
    got = await onProject(s, "project assignable", (a) =>
      ProjectsClient.assignable(a, projectId),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return undefined;
    throw e;
  }
  let more = false;
  const ids = [...got.ids];
  if (got.ownerType === "Organization") {
    const members = await orgMemberIds(
      s,
      { id: got.ownerId, login: "" },
      null,
    ).catch((e: unknown) => {
      // Someone given a role who isn't a member doesn't see the members: the Project's own are offered.
      if (e instanceof HttpError && e.status < 500) return undefined;
      throw e;
    });
    if (members !== undefined) {
      ids.push(...memberIds(members));
      more = members.cursor !== null;
    }
  }
  s.budget.spend("directory assignable");
  const people = await directoryAssignable(await s.directory(), ids, q.trim());
  return { people, more: more || people.length === 100 };
}

/**
 * A draft's assignees by login, as a Project names them: the directory's people and agents, one read
 * each (2, together). A login that's no one here is named, so the form can say which.
 */
async function assigneesNamed(
  s: Services,
  logins: readonly string[],
): Promise<Projects.ProjectPerson[] | { readonly unknown: string }> {
  if (logins.length === 0) return [];
  s.budget.spend("directory accounts by login");
  s.budget.spend("directory agents by login");
  const r = await s.directory();
  const [people, agents] = await Promise.all([
    accountsByLogins(
      r,
      logins.filter((l) => !l.includes("/")),
    ),
    agentsByLogins(
      r,
      logins.filter((l) => l.includes("/")),
    ),
  ]);
  const named: Projects.ProjectPerson[] = [];
  for (const login of logins) {
    const agent = agents.get(login.toLowerCase());
    const account = people.get(login.toLowerCase());
    if (agent !== undefined)
      named.push({ id: agent.id, login: agent.login, type: "Bot" });
    else if (account !== undefined && account.type === "User")
      named.push({ id: account.id, login: account.login, type: "User" });
    else return { unknown: login };
  }
  return named;
}

/** A write that changed nothing, or not everything: the view drawn again with what was typed. */
export interface PaneRefused {
  readonly status: number;
  /** The view's number, and its address with the panel open (no outcome in it). */
  readonly view: string;
  readonly back: URL;
  readonly itemId: number;
  readonly typed: Typed;
  /** The form it came from: `draft`, `convert`, `comment`, `edit` or `fields`. */
  readonly op: string;
  readonly why: string;
  /** Someone else changed the draft's title or body: the panel shows theirs beside what was typed. */
  readonly conflict: boolean;
  /** `fields`: what was posted, for the form to hold. */
  readonly unsaved?: Unsaved | undefined;
}

/** Where a write goes next, or the view to draw again with what was typed. */
export type PaneOutcome =
  | { readonly to: string }
  | { readonly refused: PaneRefused };

/**
 * A draft's text as the form was drawn with it, short enough to post back: so a save can tell
 * someone else's edit of the text from any other change to the item (its Status, its place).
 */
export async function draftMark(d: {
  readonly title: string;
  readonly body: string;
}): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([d.title, d.body])),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Saves the draft's text. "theirs": someone else changed that text since the form was drawn;
 * "issue": they converted it, and it's a draft no longer. Neither writes anything.
 */
async function saveDraft(
  s: Services,
  projectId: number,
  itemId: number,
  typed: Typed,
  was: string,
  expect: number | null,
): Promise<"saved" | "theirs" | "issue"> {
  const patch = (at: number | null) =>
    onProject(s, "project draft", (a) =>
      ProjectsClient.patchItem(a, projectId, itemId, {
        values: [],
        named: [],
        archived: null,
        draft: { title: typed.title, body: typed.body, assignees: null },
        position: null,
        expect: at,
      }),
    );
  const first = await patch(expect);
  if ("changed" in first) return "saved";
  const now = first.conflict.item;
  if (now.content.type !== "DraftIssue") return "issue";
  const mark = await draftMark(now.content.draft);
  // Someone saved the very same words: there's nothing of theirs to lose.
  if (mark === (await draftMark(typed))) return "saved";
  if (mark !== was) return "theirs";
  // Only something else about the item changed: the text is still what the form was drawn with.
  return "changed" in (await patch(now.updatedAt)) ? "saved" : "theirs";
}

/**
 * The panel form's write: where it goes next, the view it came from with the panel open and what
 * happened, or, refused, that view to draw with what was typed. Undefined when the route names no
 * Project the viewer sees, or no item of it.
 */
export async function paneWrite(
  s: Services,
  route: ProjectRoute,
  rawItem: string,
  request: Request,
): Promise<PaneOutcome | undefined> {
  if (!ID.test(rawItem)) return undefined;
  const itemId = Number(rawItem);
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const form = await request.formData();
  const get = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.replace(/\r\n?/g, "\n") : "";
  };
  const back = backTo(base, get("back"), itemId);
  const typed: Typed = {
    title: get("title").trim(),
    body: get("body"),
    repo: get("repo").trim(),
  };
  const was = get("was");
  const expect = ID.test(get("expect")) ? Number(get("expect")) : null;
  // A `back` that named no view leads to the Project, which opens its first: the first made, here.
  const view = /\/views\/([1-9]\d{0,9})$/.exec(back.pathname)?.[1] ?? "1";
  const refused = (
    status: number,
    why: string,
    conflict = false,
    unsaved?: Unsaved,
  ): PaneOutcome => ({
    refused: {
      status,
      view,
      back,
      itemId,
      typed,
      op: get("op"),
      why,
      conflict,
      unsaved,
    },
  });
  const op = get("op");
  let saved = false;
  let opening = false;
  // Said of a convert whose draft was saved first.
  const kept = () =>
    saved ? "Your draft is saved, but not converted." : "Nothing was changed.";
  try {
    // The item's own fields, set together (components/projects/ItemFields.astro).
    if (op === "fields") {
      const got = await onProject(s, "project item", (a) =>
        ProjectsClient.item(a, found.id, itemId),
      );
      const { posted, was: shown } = postedOf(form);
      const done = await saveItemFields(s, ownOf(got), posted, shown);
      if ("bad" in done)
        return refused(done.now === undefined ? 422 : 409, done.bad, false, {
          posted,
          was: shown,
        });
      return {
        to: said(
          back,
          "done",
          done.changed.length === 0
            ? "Nothing changed."
            : `Set ${listed(done.changed)}.`,
        ),
      };
    }
    // A comment on the item's issue or pull request, as the viewer: its repository decides who may.
    if (op === "comment") {
      if (typed.body.trim() === "")
        return refused(422, "A comment needs some text. Nothing was posted.");
      if (typed.body.length > MAX_BODY)
        return refused(
          422,
          `A comment is at most ${MAX_BODY.toLocaleString("en-US")} characters, and this is ${typed.body.length.toLocaleString("en-US")}. Nothing was posted.`,
        );
      const got = await onProject(s, "project item", (a) =>
        ProjectsClient.item(a, found.id, itemId),
      );
      const facts = contentFacts(got.item.content);
      if (facts === undefined)
        return refused(
          422,
          "Only an issue or pull request takes comments. Nothing was posted.",
        );
      try {
        await repoIssueWrites(
          s,
          { repoId: facts.repoId, full: `${facts.owner}/${facts.repo}` },
          facts.number,
        ).comment(typed.body, sendIdOf(form));
      } catch (e) {
        // Its id had posted something before, or can't anymore (lib/repo/send-once.ts): said in full there.
        if (e instanceof ApiError) return refused(e.status, e.message);
        if (!(e instanceof HttpError) || e.status >= 500) throw e;
        return refused(
          e.status,
          e.status === 403 || e.status === 404
            ? "You can't comment there. Nothing was posted."
            : `Nothing was posted: ${e.message}.`,
        );
      }
      return { to: said(back, "done", "Commented.") };
    }
    // The issue's or pull request's own title and text, as its page edits them: only what was
    // changed is sent, with what the panel showed, and the repository refuses (409) a text someone
    // changed since.
    if (op === "edit") {
      if (typed.title === "")
        return refused(422, "It needs a title. Nothing was changed.");
      if (typed.title.length > MAX_TITLE)
        return refused(
          422,
          `A title is at most ${String(MAX_TITLE)} characters. Nothing was changed.`,
        );
      if (typed.body.length > MAX_BODY)
        return refused(
          422,
          `Its text is at most ${MAX_BODY.toLocaleString("en-US")} characters, and this is ${typed.body.length.toLocaleString("en-US")}. Nothing was changed.`,
        );
      const changes = titleAndBody(form);
      if (changes.title === undefined && changes.body === undefined)
        return { to: said(back, "done", "Nothing changed.") };
      const got = await onProject(s, "project item", (a) =>
        ProjectsClient.item(a, found.id, itemId),
      );
      const facts = contentFacts(got.item.content);
      if (facts === undefined)
        return refused(
          422,
          "Only an issue or pull request is edited here. Nothing was changed.",
        );
      try {
        await repoIssueWrites(
          s,
          { repoId: facts.repoId, full: `${facts.owner}/${facts.repo}` },
          facts.number,
        ).update(changes);
      } catch (e) {
        if (!(e instanceof HttpError) || e.status >= 500) throw e;
        return refused(
          e.status,
          e.status === 409
            ? "Someone changed it since you opened it. What it says now is above, and what you typed is in the form. Nothing was changed."
            : e.status === 403 || e.status === 404
              ? "You can't edit it. Nothing was changed."
              : `Nothing was changed: ${e.message}.`,
          e.status === 409,
        );
      }
      return { to: said(back, "done", "Saved.") };
    }
    // A draft's assignees, the whole set ticked (components/projects/ItemPane.astro), as an issue's
    // sidebar sets them: only whom the picker offered can be ticked, so a name nobody has is stale.
    if (op === "assignees") {
      const ticked = new Map<string, string>();
      for (const v of form.getAll("assignee"))
        if (typeof v === "string" && v !== "") ticked.set(v.toLowerCase(), v);
      const logins = [...ticked.values()];
      if (logins.length > MAX_DRAFT_ASSIGNEES)
        return refused(
          422,
          `A draft has at most ${String(MAX_DRAFT_ASSIGNEES)} assignees. Nothing was changed.`,
        );
      const who = await assigneesNamed(s, logins);
      if ("unknown" in who)
        return refused(
          422,
          `${who.unknown} can't be assigned anymore. Nothing was changed.`,
        );
      await onProject(s, "project draft", (a) =>
        ProjectsClient.patchItem(a, found.id, itemId, {
          values: [],
          named: [],
          archived: null,
          draft: { title: null, body: null, assignees: who },
          position: null,
          expect: null,
        }),
      );
      return {
        to: said(
          back,
          "done",
          who.length === 0
            ? "Nobody is assigned now."
            : `Assigned ${listed(who.map((p) => p.login))}.`,
        ),
      };
    }
    if (op !== "draft" && op !== "convert")
      return refused(422, "Nothing was changed.");
    if (typed.title === "")
      return refused(422, "A draft needs a title. Nothing was changed.");
    if (typed.title.length > MAX_TITLE)
      return refused(
        422,
        `A title is at most ${String(MAX_TITLE)} characters. Nothing was changed.`,
      );
    if (typed.body.length > MAX_BODY)
      return refused(
        422,
        `A body is at most ${MAX_BODY.toLocaleString("en-US")} characters, and this is ${typed.body.length.toLocaleString("en-US")}. Nothing was changed.`,
      );
    // Converting saves what's typed above it first, so the issue opens with it.
    if (op === "draft" || (await draftMark(typed)) !== was) {
      const how = await saveDraft(s, found.id, itemId, typed, was, expect);
      if (how === "issue")
        return refused(
          409,
          "Someone else converted this draft to an issue while you were typing. What you typed isn't saved: it's below, to copy.",
        );
      if (how === "theirs")
        return refused(
          409,
          "Someone else changed this draft while you were typing. Theirs is below what you typed; saving again replaces it with yours.",
          true,
        );
      saved = true;
    }
    if (op === "draft") return { to: said(back, "done", "Saved.") };
    const name = typed.repo.replace(/^\/+|\/+$/g, "");
    const [owner, repo, ...rest] = name.split("/");
    if (
      owner === undefined ||
      repo === undefined ||
      owner === "" ||
      repo === "" ||
      rest.length > 0
    )
      return refused(422, `Name the repository as owner/name. ${kept()}`);
    s.budget.spend("directory repository by name");
    const target = await repoByName(await s.directory(), owner, repo);
    if (target === undefined)
      return refused(
        422,
        `There's no repository ${name} you can read. ${kept()}`,
      );
    opening = true;
    const done = await onProject(s, "project draft convert", (a) =>
      ProjectsClient.convertDraft(a, found.id, itemId, {
        repoId: target.id,
        owner: target.owner,
        repo: target.name,
      }),
    );
    const c = done.item.content;
    const n =
      c.type === "Issue" || c.type === "PullRequest"
        ? ` as ${target.owner}/${target.name}#${String(c.facts.number)}`
        : "";
    return { to: said(back, "done", `Converted to an issue${n}.`) };
  } catch (e) {
    // Its issue is opened once however often it's asked for (projects-ops.ts openDraft).
    if (opening && e instanceof HttpError && e.status >= 500)
      return refused(
        e.status,
        `${saved ? "Your draft is saved. " : ""}We can't tell yet whether it became an issue. Convert it again without changing it: that won't open a second one.`,
      );
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const converting = op === "convert" && (saved || typed.repo !== "");
    if (e.status === 404 && !converting) return undefined;
    const why =
      e.status === 403
        ? saved || (converting && (await draftMark(typed)) === was)
          ? `You can't open issues in that repository. ${kept()}`
          : "Only the Project's writers can change its items. What you typed isn't saved: copy it to keep it."
        : e.status === 404
          ? `That repository isn't one you can open issues in. ${kept()}`
          : `That didn't work: ${e.message}. ${kept()}`;
    return refused(e.status, why);
  }
}

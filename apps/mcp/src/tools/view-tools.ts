// The views' tool (the gateway's show_for_you, now show_open), which draws what's open that names a
// person. Listed only to a person's connection whose client draws views (tools.ts toolsFor).
import { subjectLinks } from "@githost/github-shapes/notifications";
import { namedByIds, reposByIds } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { reviews as readReviews } from "@githost/repo/reads";
import { OPEN_VIEW } from "../ui/ui.ts";
import { INBOX_PURPOSE, iso, loginOf } from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  toolResult,
  type Tool,
} from "./tool.ts";

/** Rows a page of what's open; and how far into each source it reads. */
const OPEN_PAGE = 3;
const OPEN_READ = 30;

/** What's open that names you, by the GitHub mechanism that names you. */
type OpenKind = "review" | "assigned" | "mention" | "goal_done";

interface OpenItem {
  readonly kind: OpenKind;
  readonly title: string;
  readonly repo: string;
  readonly page: string;
  readonly at: string;
  readonly number?: number;
  readonly author?: string;
}

/** A notification's reason, as the kind of row it is; undefined for those the view leaves out. */
const KIND_OF: Readonly<Record<string, OpenKind>> = {
  assign: "assigned",
  mention: "mention",
  team_mention: "mention",
  goal_closed: "goal_done",
};

/** Each kind's words in the text answer, as the view says them. */
const SAID: Readonly<Record<OpenKind, string>> = {
  review: "Review requested",
  assigned: "Assigned",
  mention: "Mentioned",
  goal_done: "Goal closed",
};

const showOpen: Tool = {
  name: "show_open",
  title: "Show what's open",
  description:
    "Shows what's open that names you across your programs as a view, through GitHub's own mechanisms: open pull requests whose review is requested of you, and your unread notifications for an assignment, a mention (an open question is an issue, often labeled `question`, that mentions you) or a goal you set that was closed. Newest first, " +
    String(OPEN_PAGE) +
    " at a time (`page` for more). Every row links to its page. Showing it marks nothing as seen.",
  inputSchema: object(
    {
      page: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "Which page: 1 is the newest.",
      },
    },
    [],
  ),
  annotations: { title: "Show what's open", ...READ },
  purpose: INBOX_PURPOSE,
  otherPurposes: ["reads"],
  // The review requests, the notifications, and the repositories' and the authors' names.
  bound: 4,
  write: false,
  view: "show",
  resource: OPEN_VIEW,
  async handler(a, ctx) {
    const page = int(a, "page", 1, 10);
    if (typeof page === "string") return badArguments(page);
    const p = page ?? 1;
    const inbox = (token: string) => ({
      InboxDomain: ctx.bindings.InboxDomain,
      token,
    });
    const me = { accountId: ctx.principal.id };
    const reviews = await ctx.call(
      "repo",
      (token) =>
        readReviews(
          { RepoService: ctx.bindings.RepoService, token },
          {
            filter: "involved",
            state: "open",
            kind: "pull",
            repoId: null,
            cursor: null,
            limit: OPEN_READ,
          },
        ),
      "reads",
    );
    const threads = await ctx.call("repo", (token) =>
      InboxClient.threads(inbox(token), me, {
        all: false,
        participating: false,
        since: null,
        before: null,
        repoId: null,
        cursor: null,
        limit: 50,
      }),
    );
    const requested = reviews.reviews.filter(
      (r) =>
        r.pull !== null &&
        r.pull.waitingOn.kind === "reviewers" &&
        r.pull.waitingOn.accounts.includes(ctx.principal.id),
    );
    const reviewing = new Set(
      requested.map((r) => String(r.repoId) + "#" + String(r.number)),
    );
    // A pull request whose review is requested is listed once, as a review.
    const named = threads.threads.filter(
      (t) =>
        t.repo !== null &&
        KIND_OF[t.reason] !== undefined &&
        !(
          t.subject.type === "PullRequest" &&
          reviewing.has(
            String(t.repo.repoId) + "#" + String(t.subject.number ?? ""),
          )
        ),
    );
    const repos = await reposByIds(ctx.directory, [
      ...requested.map((r) => r.repoId),
      ...named.flatMap((t) => (t.repo === null ? [] : [t.repo.repoId])),
    ]);
    const authors = await namedByIds(ctx.directory, [
      ...new Set(requested.map((r) => r.authorId)),
    ]);
    const full = (id: number): string | undefined => {
      const r = repos.get(id);
      return r === undefined ? undefined : r.owner + "/" + r.name;
    };
    const items: OpenItem[] = [];
    for (const r of requested) {
      const repo = full(r.repoId);
      if (repo === undefined) continue;
      items.push({
        kind: "review",
        title: r.title,
        repo,
        number: r.number,
        author: loginOf(authors, r.authorId) ?? "",
        page: ctx.links + "/" + repo + "/pull/" + String(r.number),
        at: iso(r.updatedAt) ?? "",
      });
    }
    for (const t of named) {
      const kind = KIND_OF[t.reason];
      const repo = t.repo === null ? undefined : full(t.repo.repoId);
      if (kind === undefined || repo === undefined) continue;
      items.push({
        kind,
        title: t.subject.title,
        repo,
        // Its web page, absolute: the Inbox keeps a by-id path (or none).
        page:
          t.subject.url !== ""
            ? subjectLinks(ctx.links, repo, t.subject.type, t.subject.url)
                .html_url
            : ctx.links + "/" + repo,
        at: iso(t.updatedAt) ?? "",
      });
    }
    items.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
    const shown = items.slice((p - 1) * OPEN_PAGE, p * OPEN_PAGE);
    const more = items.length > p * OPEN_PAGE;
    const lines = shown.map(
      (i) => SAID[i.kind] + ": " + i.title + " (" + i.repo + ") " + i.page,
    );
    return toolResult(
      false,
      {
        items: shown,
        page: p,
        more,
        total: items.length,
        ...(threads.withheld === undefined
          ? {}
          : { withheld: threads.withheld }),
      },
      shown.length === 0
        ? threads.withheld === undefined
          ? "Nothing open names you."
          : "Nothing open that you may see here names you. Your token or grant leaves out: " +
            threads.withheld.join(", ") +
            "."
        : lines.join("\n") +
            (more
              ? "\n" +
                String(items.length - p * OPEN_PAGE) +
                " more: page " +
                String(p + 1)
              : ""),
    );
  },
};

export { showOpen };

// promote (the gateway's; program tests/parity/authority.ts A-708): POST /issues/:n/promote on
// S(mcp, collab) for the caller's seal, issues:write (the author or triage) on an issue, and
// contents:write, as one commit by the caller, on a number an issue file holds. The directory batch
// and one write.
import { mentionsAmong } from "@githost/rest/names";
import { issueSlug } from "@githost/lib/record-page";
import * as IssuesClient from "@githost/repo/issues-client";
import * as RecordClient from "@githost/repo/record-client";
import type * as Record_ from "@githost/repo/record";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  mentionLogins,
  pageOf,
  positive,
  repoName,
  resolve,
  type Resolved,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
} from "./tool.ts";

/** The repository's page, under its current name. */
const repoPage = (ctx: ToolContext, names: Resolved): string =>
  ctx.links + "/" + names.repo.owner + "/" + names.repo.name;

/** A path as URL segments, each encoded. */
const segments = (p: string): string =>
  p.split("/").map(encodeURIComponent).join("/");

/** The child file a promote opened, as the tool answers it. */
const promotedFile = (
  ctx: ToolContext,
  names: Resolved,
  made: { readonly number: number | null; readonly commit: string | null },
  path: string,
): ReturnType<typeof toolResult> =>
  toolResult(
    false,
    {
      path,
      commit: made.commit,
      number: made.number,
      subject: "file:" + path,
      page: repoPage(ctx, names) + "/issues/" + segments(issueSlug(path)),
    },
    "opened file:" + path,
  );

/**
 * The issue `subject` names: promote's argument before `number`, which sessions that began then still
 * send. Its number (`issue:12`, `#12`, `12`), or an issue file's path (`file:<path>`, or the path).
 */
function subjectOf(subject: string): number | { readonly path: string } {
  const digits = /^(?:issue:|#)?([1-9]\d{0,14})$/.exec(subject)?.[1];
  return digits === undefined
    ? { path: subject.replace(/^file:/, "").replace(/^\/+|\/+$/g, "") }
    : Number(digits);
}

const promote: Tool = {
  name: "promote",
  title: "Make a checklist item a child issue",
  description:
    "Makes an unticked checklist item (- [ ] text) of an issue an issue of its own, as you, and the item a plain line naming it: the child carries its own state. An issue's item becomes `- text (#12)` and the child its last sub-issue, for its author or triage and up (`parent_refused` says why when it couldn't be one: triage, or the parent is full). An issue file's child is a new file beside it whose parent: names it, the item a link to it (- [text](child.md)), in one commit. `item` is the item's text as written; `title` defaults to it.",
  inputSchema: object(
    {
      repo: S.repo,
      number: S.number,
      item: { type: "string", minLength: 1, maxLength: 1024 },
      title: { type: "string", minLength: 1, maxLength: 256 },
      markdown: { type: "string", description: "The child's body." },
    },
    ["repo", "number", "item"],
  ),
  older: ["subject"],
  annotations: {
    title: "Make a checklist item a child issue",
    ...WRITE_ONCE,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the promote; an older session's file by path, its number first.
  bound: 3,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const subject = str(a, "subject");
    const issue =
      a["number"] === undefined && subject !== undefined
        ? subjectOf(subject)
        : positive(a, "number");
    if (typeof issue === "string") return badArguments(issue);
    const item = str(a, "item");
    if (item === undefined) return badArguments("item is required");
    const title = str(a, "title");
    const body = str(a, "markdown");
    const full = r.owner + "/" + r.name;
    const names = await resolve(
      ctx,
      r.owner,
      r.name,
      mentionLogins(body, full),
    );
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const number =
      typeof issue === "number"
        ? issue
        : (
            await ctx.call("repo", (token) =>
              RecordClient.readRecordFile(
                collab(ctx, token),
                repoId,
                issue.path,
              ),
            )
          ).file.number;
    if (number === null)
      return badArguments(
        "that file has no issue number: give an issue's number",
      );
    const made = await ctx.call("repo", (token) =>
      IssuesClient.promote(collab(ctx, token), repoId, number, {
        item,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...mentionsAmong(names, body, full),
      }),
    );
    if (made.path !== null) return promotedFile(ctx, names, made, made.path);
    const n = made.number ?? 0;
    return toolResult(
      false,
      {
        number: n,
        subject: "issue:" + String(n),
        page: pageOf(ctx, names, n, false),
        parent: made.parentRefused === null ? number : null,
        ...(made.parentRefused === null
          ? {}
          : { parent_refused: made.parentRefused }),
      },
      made.parentRefused === null
        ? "opened #" + String(n) + ", a sub-issue of #" + String(number)
        : "opened #" +
            String(n) +
            ", not a sub-issue of #" +
            String(number) +
            ": " +
            made.parentRefused,
    );
  },
};

export { promote };

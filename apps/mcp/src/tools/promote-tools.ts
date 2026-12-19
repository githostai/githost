// promote (the gateway's; program tests/parity/authority.ts A-708): POST /issues/:n/promote on
// S(mcp, collab) for the caller's seal, issues:write (the author or triage). The directory batch and
// one write.
import { mentionsAmong } from "@githost/rest/names";
import * as IssuesClient from "@githost/repo/issues-client";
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
} from "./collab-kit.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

const promote: Tool = {
  name: "promote",
  title: "Make a checklist item a child issue",
  description:
    "Makes an unticked checklist item (- [ ] text) of an issue an issue of its own, as you, and the item a plain line naming it: the child carries its own state. The item becomes `- text (#12)` and the child its last sub-issue, for its author or triage and up (`parent_refused` says why when it couldn't be one: triage, or the parent is full). `item` is the item's text as written; `title` defaults to it.",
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
  annotations: {
    title: "Make a checklist item a child issue",
    ...WRITE_ONCE,
  },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the promote.
  bound: 2,
  write: true,
  tells: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const number = positive(a, "number");
    if (typeof number === "string") return badArguments(number);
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
    const made = await ctx.call("repo", (token) =>
      IssuesClient.promote(collab(ctx, token), repoId, number, {
        item,
        ...(title !== undefined ? { title } : {}),
        ...(body !== undefined ? { body } : {}),
        ...mentionsAmong(names, body, full),
      }),
    );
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

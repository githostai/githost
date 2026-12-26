// What a pull request was asked for, as its page shows it beside the merge box (githost#1095): the request's own words,
// read from its issue as the page opens. Pure: the read is pulls-client's `page` with `askedAs`.
import type * as Issues from "@githost/repo/issues";
import { bodyBy, type Body } from "@githost/rest/bodies";
import type { Edited, User } from "../collab.ts";
import { authorIds } from "@githost/github-shapes/people";
import { authorOf, editedOf, type People, viaOf } from "./collab.ts";
import { opening } from "../opening.ts";

/** Somebody's words on a request: the request itself, or what they added. */
export interface AskedWords {
  readonly text: string;
  readonly html: string | undefined;
  /** How many more words there are past `text`. */
  readonly left: number;
  readonly at: number;
  readonly edited?: Edited | undefined;
  readonly via: string | null;
}

export interface AskedRequest extends AskedWords {
  readonly number: number;
  readonly title: string;
  readonly by: User;
  /** When somebody else gave it this title, and what it was before. */
  readonly renamed?: {
    readonly by: User;
    readonly at: number;
    readonly from: string;
  };
  /** What they've written there since, oldest first, each with its comment. */
  readonly later: readonly (AskedWords & { readonly comment: number })[];
  readonly earlier: boolean;
}

export interface AskedFor {
  readonly requests: readonly AskedRequest[];
  readonly more: Issues.Asked["more"];
  readonly elsewhere: Issues.Asked["elsewhere"];
  readonly mentions: Issues.Asked["mentions"];
}

/** Everybody it names, for the page's one read of names. */
export const askedIds = (asked: Issues.Asked | undefined): number[] =>
  (asked?.requests ?? []).flatMap((r) => [
    ...authorIds(r.author),
    ...(r.renamed === undefined ? [] : authorIds(r.renamed.by)),
    ...[r, ...r.later].flatMap((w) => w.edited?.by ?? []),
  ]);

/** Its words, for the page's one render: each request's, then what was added to it. */
export const askedBodies = (asked: Issues.Asked | undefined): Body[] =>
  (asked?.requests ?? []).flatMap((r) =>
    [r, ...r.later].map((w) => bodyBy(w.author, opening(w.body).text)),
  );

/** `html` is askedBodies' render, in its order. */
export function askedOnPage(
  asked: Issues.Asked,
  who: People,
  html: readonly (string | undefined)[],
): AskedFor {
  let next = 0;
  const words = (
    w: Pick<Issues.Request, "body" | "author" | "createdAt" | "edited">,
  ): AskedWords => ({
    ...opening(w.body),
    html: html[next++],
    at: w.createdAt,
    ...editedOf(w.edited, authorOf(w.author, who), who),
    via: viaOf(w.author),
  });
  return {
    requests: asked.requests.map((r) => ({
      ...words(r),
      number: r.number,
      title: r.title,
      by: authorOf(r.author, who),
      ...(r.renamed === undefined
        ? {}
        : { renamed: { ...r.renamed, by: authorOf(r.renamed.by, who) } }),
      later: r.later.map((c) => ({ ...words(c), comment: c.commentId })),
      earlier: r.earlier,
    })),
    more: asked.more,
    elsewhere: asked.elsewhere,
    mentions: asked.mentions,
  };
}

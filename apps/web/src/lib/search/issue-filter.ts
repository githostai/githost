// The issues list's filter box (#355): the list's filters written as the search query they mean, and
// one qualifier of a typed query swapped for another, so a menu or a tab changes what was typed
// rather than throwing it away. The query's syntax is search's (lib/search/issue-query.ts).

import type { SearchIssue } from "../api";
import type { IssueRow } from "../repo/collab";
import { tokensOf } from "@githost/rest/search-query";

/** The longest query the box takes, as the search page's. */
export const FILTER_MAX = 256;

/** `key:value`, quoted when the value has a space, as search reads it. */
export const qualifier = (key: string, value: string): string =>
  `${key}:${/\s/.test(value) ? `"${value.replaceAll('"', "")}"` : value}`;

/** A qualifier's key and value, lowercased and unquoted; undefined for a word. */
function partsOf(t: string): { key: string; value: string } | undefined {
  const m = /^(-?[a-z-]+):(.+)$/i.exec(t);
  if (m === null) return undefined;
  return {
    key: (m[1] ?? "").toLowerCase(),
    value: (m[2] ?? "").replaceAll('"', "").toLowerCase(),
  };
}

/** What one menu or the tabs write: the qualifiers it owns, and the one it sets (undefined for none). */
export interface Requalify {
  readonly owns: (key: string, value: string) => boolean;
  readonly set: string | undefined;
}

/** `q` with the tokens `r` owns dropped and its own added at the end, single-spaced. */
export function requalify(q: string, r: Requalify): string {
  const kept = tokensOf(q).filter((t) => {
    const p = partsOf(t);
    return p === undefined || !r.owns(p.key, p.value);
  });
  return [...kept, ...(r.set === undefined ? [] : [r.set])].join(" ");
}

/** The qualifiers each of the list's controls owns. */
export const OWNS = {
  state: (k: string, v: string) =>
    (k === "is" && (v === "open" || v === "closed")) || k === "state",
  label: (k: string, v: string) =>
    k === "label" || (k === "no" && v === "label"),
  assignee: (k: string, v: string) =>
    k === "assignee" || (k === "no" && v === "assignee"),
  milestone: (k: string, v: string) =>
    k === "milestone" || (k === "no" && v === "milestone"),
  author: (k: string) => k === "author",
  sort: (k: string) => k === "sort",
} as const;

/** A search result as the list's row: search doesn't give assignees or blocking, so a row found by a query names neither. */
export function searchRowOf(i: SearchIssue): IssueRow {
  return {
    number: i.number,
    title: i.title,
    state: i.state,
    assignees: [],
    labels: i.labels.map((l) => l.name),
    author:
      i.user === null
        ? { login: null, name: "ghost" }
        : {
            login: i.user.login,
            kind: i.user.type === "Bot" ? "agent" : "user",
          },
    created: i.created_at,
    comments: i.comments,
    blocked: false,
  };
}

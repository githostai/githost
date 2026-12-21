// What an issue and pull request search narrows a reviews read to beyond the list's own filters:
// those of main's search qualifiers the Tenant's reviews table answers exactly (author:, assignee:
// and no:assignee, review-requested:, mentions:, commenter:, involves:, user: and org:, label: and no:label, milestone: and no:milestone,
// parent-issue: and type: (an issue type's name), is:blocked and is:blocking, blocked-by: and blocking: (as the issues they come to),
// is:merged and is:unmerged, draft:, base:, review:, status:, comments:, and updated:, created:, closed: and merged:, and
// archived:), its order (sort:), and
// whether to count the matches. One wire form
// for every hop (web's read, the merged reads' sources, the Tenant's pull): query parameters,
// written by narrowParams and read back by narrowOf.

import { HttpError } from "@githost/lib/http-error";
import * as Reviews from "./reviews.ts";

/** The parameters narrowParams writes, in the order it writes them. */
const NARROW_KEYS = [
  "authorId",
  "involvedId",
  "noAssignee",
  "requestedId",
  "mentionedId",
  "commenterId",
  "involvesId",
  "ownerId",
  "labels",
  "notLabels",
  "noLabel",
  "milestone",
  "noMilestone",
  "parent",
  "type",
  "hasParent",
  "typed",
  "subIssues",
  "blocked",
  "blocking",
  "among",
  "merged",
  "draft",
  "base",
  "review",
  "status",
  "comments",
  "updated",
  "created",
  "closed",
  "mergedAt",
  "archived",
  "count",
  "prefix",
  "in",
  "order",
] as const;

/** A narrowing as query parameters (null leaves one out), for a client's query string. */
function narrowParams(
  n: Reviews.Narrow,
): Record<(typeof NARROW_KEYS)[number], string | number | null> {
  return {
    authorId: n.authorId ?? null,
    involvedId: n.involvedId ?? null,
    noAssignee: n.noAssignee === true ? "true" : null,
    requestedId: n.requestedId ?? null,
    mentionedId: n.mentionedId ?? null,
    commenterId: n.commenterId ?? null,
    involvesId: n.involvesId ?? null,
    ownerId: n.ownerId ?? null,
    labels:
      n.labels === undefined || n.labels.length === 0
        ? null
        : JSON.stringify(n.labels),
    notLabels:
      n.notLabels === undefined || n.notLabels.length === 0
        ? null
        : JSON.stringify(n.notLabels),
    noLabel: n.noLabel === true ? "true" : null,
    milestone: n.milestone ?? null,
    noMilestone: n.noMilestone === true ? "true" : null,
    parent: n.parent ?? null,
    type: n.type ?? null,
    hasParent: n.hasParent === undefined ? null : String(n.hasParent),
    typed: n.typed === undefined ? null : String(n.typed),
    subIssues: n.subIssues === undefined ? null : String(n.subIssues),
    blocked: n.blocked === true ? "true" : null,
    blocking: n.blocking === true ? "true" : null,
    among: n.among === undefined ? null : JSON.stringify(n.among),
    merged: n.merged === undefined ? null : String(n.merged),
    draft: n.draft === undefined ? null : String(n.draft),
    base: n.base ?? null,
    review: n.review ?? null,
    status: n.status ?? null,
    comments: n.comments === undefined ? null : rangeText(n.comments),
    updated: n.updated === undefined ? null : rangeText(n.updated),
    created: n.created === undefined ? null : rangeText(n.created),
    closed: n.closed === undefined ? null : rangeText(n.closed),
    mergedAt: n.mergedAt === undefined ? null : rangeText(n.mergedAt),
    archived: n.archived === undefined ? null : String(n.archived),
    count: n.count === true ? "1" : null,
    prefix: n.prefix === true ? "1" : null,
    in: n.in === undefined || n.in.length === 0 ? null : n.in.join(","),
    order: n.order ?? null,
  };
}

/** A narrowing as one string of query parameters (empty for none), for a wire that carries it whole. */
function narrowText(n: Reviews.Narrow): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(narrowParams(n)))
    if (v !== null) out.set(k, String(v));
  return out.toString();
}

/** The narrowing `params` hold; 400 contract for a value that isn't one. */
function narrowOf(params: URLSearchParams): Reviews.Narrow {
  const authorId = idOf(params, "authorId");
  const involvedId = idOf(params, "involvedId");
  const noAssignee = boolOf(params, "noAssignee");
  const requestedId = idOf(params, "requestedId");
  const mentionedId = idOf(params, "mentionedId");
  const commenterId = idOf(params, "commenterId");
  const involvesId = idOf(params, "involvesId");
  const ownerId = idOf(params, "ownerId");
  const labels = labelsOf(params, "labels");
  const notLabels = labelsOf(params, "notLabels");
  const noLabel = boolOf(params, "noLabel");
  const milestone = params.get("milestone") ?? undefined;
  if (milestone !== undefined && (milestone === "" || milestone.length > 256))
    contract("milestone must be a milestone's title");
  const noMilestone = boolOf(params, "noMilestone");
  const parent = idOf(params, "parent");
  const type = params.get("type") ?? undefined;
  if (type !== undefined && (type === "" || type.length > 64))
    contract("type must be an issue type's name");
  const hasParent = boolOf(params, "hasParent");
  const typed = boolOf(params, "typed");
  const subIssues = boolOf(params, "subIssues");
  const blocked = boolOf(params, "blocked");
  const blocking = boolOf(params, "blocking");
  const among = keysOf(params, "among");
  const merged = boolOf(params, "merged");
  const draft = boolOf(params, "draft");
  const base = params.get("base") ?? undefined;
  if (base !== undefined && (base === "" || base.length > 255))
    contract("base must be a branch");
  const review = oneOf(params, "review", Reviews.SEARCH_REVIEWS);
  const status = oneOf(params, "status", Reviews.SEARCH_STATUSES);
  const comments = rangeOf(params, "comments");
  const updated = rangeOf(params, "updated");
  const created = rangeOf(params, "created");
  const closed = rangeOf(params, "closed");
  const mergedAt = rangeOf(params, "mergedAt");
  const archivedText = params.get("archived");
  if (!(
    archivedText === null || ["true", "false", "any"].includes(archivedText)
  ))
    contract("archived must be true, false or any");
  const archived =
    archivedText === null
      ? undefined
      : archivedText === "any"
        ? "any"
        : archivedText === "true";
  const count = params.get("count");
  if (!(count === null || count === "1")) contract("count must be 1");
  const prefix = params.get("prefix");
  if (!(prefix === null || prefix === "1")) contract("prefix must be 1");
  const inText = params.get("in");
  const within =
    inText === null
      ? []
      : inText.split(",").map((w) => {
          const at = Reviews.TEXT_IN.find((t) => t === w);
          return at ?? contract("in must name title, body or comments");
        });
  const order = oneOf(params, "order", Reviews.SEARCH_ORDERS);
  return {
    ...(authorId === undefined ? {} : { authorId }),
    ...(involvedId === undefined ? {} : { involvedId }),
    ...(noAssignee === true ? { noAssignee } : {}),
    ...(requestedId === undefined ? {} : { requestedId }),
    ...(mentionedId === undefined ? {} : { mentionedId }),
    ...(commenterId === undefined ? {} : { commenterId }),
    ...(involvesId === undefined ? {} : { involvesId }),
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(labels === undefined ? {} : { labels }),
    ...(notLabels === undefined ? {} : { notLabels }),
    ...(noLabel === true ? { noLabel } : {}),
    ...(milestone === undefined ? {} : { milestone }),
    ...(noMilestone === true ? { noMilestone } : {}),
    ...(parent === undefined ? {} : { parent }),
    ...(type === undefined ? {} : { type }),
    ...(hasParent === undefined ? {} : { hasParent }),
    ...(typed === undefined ? {} : { typed }),
    ...(subIssues === undefined ? {} : { subIssues }),
    ...(blocked === true ? { blocked } : {}),
    ...(blocking === true ? { blocking } : {}),
    ...(among === undefined ? {} : { among }),
    ...(merged === undefined ? {} : { merged }),
    ...(draft === undefined ? {} : { draft }),
    ...(base === undefined ? {} : { base }),
    ...(review === undefined ? {} : { review }),
    ...(status === undefined ? {} : { status }),
    ...(comments === undefined ? {} : { comments }),
    ...(updated === undefined ? {} : { updated }),
    ...(created === undefined ? {} : { created }),
    ...(closed === undefined ? {} : { closed }),
    ...(mergedAt === undefined ? {} : { mergedAt }),
    ...(archived === undefined ? {} : { archived }),
    ...(count === null ? {} : { count: true }),
    ...(prefix === null ? {} : { prefix: true }),
    ...(within.length === 0 ? {} : { in: [...new Set(within)].sort() }),
    ...(order === undefined ? {} : { order }),
  };
}

/** Whether a narrowing narrows anything (counting aside). */
function narrows(n: Reviews.Narrow): boolean {
  return (
    n.authorId !== undefined ||
    n.involvedId !== undefined ||
    n.noAssignee === true ||
    n.requestedId !== undefined ||
    n.mentionedId !== undefined ||
    n.commenterId !== undefined ||
    n.involvesId !== undefined ||
    n.ownerId !== undefined ||
    (n.labels !== undefined && n.labels.length > 0) ||
    (n.notLabels !== undefined && n.notLabels.length > 0) ||
    n.noLabel === true ||
    n.milestone !== undefined ||
    n.noMilestone === true ||
    n.parent !== undefined ||
    n.type !== undefined ||
    n.hasParent !== undefined ||
    n.typed !== undefined ||
    n.subIssues !== undefined ||
    n.blocked === true ||
    n.blocking === true ||
    n.among !== undefined ||
    n.merged !== undefined ||
    n.draft !== undefined ||
    n.base !== undefined ||
    n.review !== undefined ||
    n.status !== undefined ||
    n.comments !== undefined ||
    n.updated !== undefined ||
    n.created !== undefined ||
    n.closed !== undefined ||
    n.mergedAt !== undefined ||
    n.archived !== undefined
  );
}

const rangeText = (r: Reviews.Range): string =>
  (r.min === null ? "" : String(r.min)) +
  ".." +
  (r.max === null ? "" : String(r.max));

function idOf(params: URLSearchParams, key: string): number | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  const n = Number(v);
  return /^[1-9]\d*$/.test(v) && Number.isSafeInteger(n)
    ? n
    : contract(key + " must be an id");
}

/**
 * `labels` or `notLabels`: a JSON array of groups, each an array of names (label:a,b is one group of two), at most
 * MAX_NARROW_LABELS of each, every name between 1 and 256 characters.
 */
function labelsOf(
  params: URLSearchParams,
  key: "labels" | "notLabels",
): (readonly string[])[] | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return contract(key + " must be JSON");
  }
  const out: (readonly string[])[] = [];
  if (!Array.isArray(parsed) || parsed.length > Reviews.MAX_NARROW_LABELS)
    return contract(
      key + " must be at most " + String(Reviews.MAX_NARROW_LABELS) + " groups",
    );
  for (const group of parsed) {
    if (
      !Array.isArray(group) ||
      group.length === 0 ||
      group.length > Reviews.MAX_NARROW_LABELS
    )
      return contract(
        "each " +
          key +
          " group must hold 1 to " +
          String(Reviews.MAX_NARROW_LABELS) +
          " names",
      );
    const names: string[] = [];
    for (const name of group) {
      if (typeof name !== "string" || name.length === 0 || name.length > 256)
        return contract("a label name must be 1 to 256 characters");
      names.push(name);
    }
    out.push(names);
  }
  return out.length === 0 ? undefined : out;
}

/** Issues as a JSON array of `[repoId, number]`, at most MAX_AMONG of them. */
function keysOf(
  params: URLSearchParams,
  key: string,
): readonly Reviews.Key[] | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return contract(key + " must be JSON");
  }
  if (!Array.isArray(parsed) || parsed.length > Reviews.MAX_AMONG)
    return contract(
      key + " must be at most " + String(Reviews.MAX_AMONG) + " issues",
    );
  const isId = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  return parsed.map((pair: unknown): Reviews.Key => {
    const [repoId, number] = Array.isArray(pair)
      ? (pair as readonly unknown[])
      : [];
    return isId(repoId) && isId(number)
      ? [repoId, number]
      : contract(key + " must hold [repoId, number] pairs");
  });
}

function boolOf(params: URLSearchParams, key: string): boolean | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  if (v === "true") return true;
  if (v === "false") return false;
  return contract(key + " must be true or false");
}

/** One of `values`, or undefined when absent. */
function oneOf<T extends string>(
  params: URLSearchParams,
  key: string,
  values: readonly T[],
): T | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  return (
    values.find((x) => x === v) ??
    contract(key + " must be one of " + values.join(", "))
  );
}

/** `min..max`, either side empty for open; both whole numbers at least 0, min ≤ max. */
function rangeOf(
  params: URLSearchParams,
  key: string,
): Reviews.Range | undefined {
  const v = params.get(key);
  if (v === null) return undefined;
  const m = /^(\d{0,16})\.\.(\d{0,16})$/.exec(v);
  if (m === null) return contract(key + " must be min..max");
  const side = (s: string | undefined): number | null =>
    s === undefined || s === "" ? null : Number(s);
  const min = side(m[1]);
  const max = side(m[2]);
  if (min === null && max === null) return contract(key + " needs a side");
  if (min !== null && max !== null && min > max)
    return contract(key + " must have min ≤ max");
  return { min, max };
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

export { NARROW_KEYS, narrowOf, narrowParams, narrowText, narrows };

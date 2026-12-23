// URL pieces the repo Worker's typed clients share: a path segment, and a query string from a
// query type. A null parameter, a false flag and an empty list are left out, so a call sends only
// what it asks.

/** One path segment, encoded. */
function pathSegment(v: string | number): string {
  return encodeURIComponent(String(v));
}

type QueryValue = string | number | boolean | readonly number[] | null;

/** `?a=1&b=x` from the parameters given, in order; "" when none are left. Lists join with commas. */
function queryString(params: Readonly<Record<string, QueryValue>>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === false) continue;
    if (typeof v === "object") {
      if (v.length > 0) q.set(k, v.join(","));
      continue;
    }
    q.set(k, String(v));
  }
  const s = q.toString();
  return s === "" ? "" : "?" + s;
}

/** A page's query: its cursor, its size, and the items a page asked by its number passes over. */
function pageQuery(q: {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
  readonly since?: number | undefined;
  readonly sort?: string | undefined;
  readonly direction?: string | undefined;
}): string {
  return queryString({
    cursor: q.cursor ?? null,
    limit: q.limit ?? null,
    skip: skipOf(q),
    since: q.since ?? null,
    sort: q.sort ?? null,
    direction: q.direction ?? null,
  });
}

/** A query's `skip` as the wire carries it: left out when there's nothing to pass over. */
function skipOf(q: { readonly skip?: number | undefined }): number | null {
  return q.skip === undefined || q.skip === 0 ? null : q.skip;
}

/** What a list of comments takes beside its page: only those changed at or after this (epoch ms). */
interface Since {
  readonly since?: number | undefined;
}

export type { QueryValue, Since };
export { pageQuery, pathSegment, queryString, skipOf };

// Which of web's calls auth and repo would refuse (githost/githost#1205). The stand-ins answer whatever seal comes,
// so a call the real service refuses would pass here and fail only on githost.ai. This stands in front of each and
// holds every call to the callee's own route table: whether the route is there, and takes that caller, for that
// purpose. It runs in the stand-ins' Worker (judged-worker.ts), whose types are stripped, so it imports only types.
import type { Route } from "@githost/lib/route-table";

/** Each object's route table by its class, and the Worker's own as `service`. */
export type Tables = Readonly<Record<string, readonly Route[]>>;

const wrong = new Set<string>();
/** The calls that would be refused, a line each. */
export const refused = (): readonly string[] => [...wrong];

/** Whether `path` is `pattern`'s, `:name(\d+)` a number, and how many of its parts are words. */
function fit(pattern: string, path: string): number | undefined {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  let words = 0;
  for (const [i, w] of want.entries()) {
    const g = decodeURIComponent(got[i] ?? "");
    if (!w.startsWith(":")) {
      if (w !== g) return undefined;
      words++;
    } else if (w.endsWith("(\\d+)") && !/^\d+$/.test(g)) return undefined;
  }
  return words;
}

/** What a seal says of itself, unchecked: the stand-ins' own are made up, and read as a person's or an agent's. */
function claimed(
  token: string,
): { readonly iss: string; readonly purpose: string } | undefined {
  try {
    const part = (token.split(".")[1] ?? "").replaceAll("-", "+");
    const v: unknown = JSON.parse(atob(part.replaceAll("_", "/")));
    const iss: unknown = Reflect.get(Object(v), "iss");
    const sub: unknown = Reflect.get(Object(v), "sub");
    const purpose: unknown = Reflect.get(Object(sub), "purpose");
    return typeof iss === "string" && typeof purpose === "string"
      ? { iss, purpose }
      : undefined;
  } catch {
    return undefined;
  }
}

function takes(route: Route, authorization: string | null): boolean {
  if (authorization === null)
    return route.accepts.some((a) => a.kind === "anonymous");
  const token = authorization.replace(/^Bearer /i, "");
  // A session's or a token's own secret, or a claim auth's stand-in handed back: neither says what it is.
  if (!token.startsWith("v2.")) return true;
  const c = claimed(token);
  return route.accepts.some((a) =>
    c === undefined
      ? a.kind === "principal"
      : a.kind === "service" &&
        a.iss.some((iss) => iss === c.iss) &&
        (a.purpose.endsWith("/")
          ? c.purpose.startsWith(a.purpose)
          : c.purpose === a.purpose),
  );
}

/** Hold a call to `to`'s routes. */
export function judge(tables: Tables, to: string, request: Request): void {
  const { pathname } = new URL(request.url);
  // A test's own switch for a stand-in.
  if (pathname.startsWith("/__")) return;
  let best: { readonly route: Route; readonly words: number } | undefined;
  for (const route of tables[to] ?? []) {
    if (route.method !== request.method) continue;
    const words = fit(route.path, pathname);
    if (words !== undefined && (best === undefined || words > best.words))
      best = { route, words };
  }
  const call = `${to} ${request.method} ${best?.route.path ?? pathname}`;
  if (best === undefined) wrong.add(call + ": no such route");
  else {
    const authorization = request.headers.get("authorization");
    if (!takes(best.route, authorization)) {
      const c = claimed(authorization ?? "");
      const who =
        authorization === null
          ? "a caller with no seal"
          : c === undefined
            ? "a viewer's own seal"
            : `${c.iss}'s "${c.purpose}"`;
      wrong.add(call + ": doesn't take " + who);
    }
  }
}

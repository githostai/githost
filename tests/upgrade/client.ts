// The upgrade test's requests: one credential against one instance, waiting out a limit, and saying which
// request failed and why.

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** The statuses that aren't a failure; none: 200, 201 and 204. */
  ok?: number[];
}

export interface Client {
  base: string;
  json: <T = unknown>(
    method: string,
    path: string,
    options?: RequestOptions,
  ) => Promise<T>;
}

/** A request the instance answered with a status it wasn't asked for. */
class StatusError extends Error {
  override readonly name = "StatusError";
}

/** An error with its causes, as `fetch failed` says nothing by itself. */
export function told(e: unknown): string {
  const parts: string[] = [];
  let at: unknown = e;
  for (let n = 0; at !== undefined && at !== null && n < 5; n++) {
    if (!(at instanceof Error)) {
      parts.push(typeof at === "string" ? at : JSON.stringify(at));
      break;
    }
    const said = `${at.name}: ${at.message}`;
    if (!parts.some((p) => p.includes(said))) parts.push(said);
    at = at.cause;
  }
  return parts.join(" <- ");
}

/** fetch, whose failure to get an answer names the request, how long it waited, and why. */
export async function fetchSaying(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const t0 = Date.now();
  try {
    return await fetch(url, init);
  } catch (e) {
    throw new Error(
      `${init.method ?? "GET"} ${url}: no answer after ${String(Date.now() - t0)} ms: ${told(e)}`,
      { cause: e },
    );
  }
}

/** Times a busy answer (429, 503) is waited out. */
const TRIES = 5;

export function client(base: string, token: string): Client {
  return {
    base,
    json: async <T>(
      method: string,
      path: string,
      { body, headers, ok = [200, 201, 204] }: RequestOptions = {},
    ): Promise<T> => {
      for (let n = 0; ; n++) {
        const r = await fetchSaying(base + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await r.text();
        if ((r.status === 429 || r.status === 503) && n < TRIES) {
          const s = Number(r.headers.get("retry-after") ?? 2 ** n);
          await new Promise((done) => setTimeout(done, 1000 * s));
          continue;
        }
        if (!ok.includes(r.status))
          throw new StatusError(
            `${method} ${path} → ${String(r.status)} ${text.slice(0, 500)}`,
          );
        return (text === "" ? undefined : JSON.parse(text)) as T;
      }
    },
  };
}

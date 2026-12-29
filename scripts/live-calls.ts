// What a walk on a deployed githost calls as the test account it walks, or as an agent it made there.
import type { LiveWalk } from "./live.ts";

/** Calls `path` of the site: as the account by itself, or with an agent's `token`. Throws, in words with no token in them. */
export const liveCalls =
  ({ base, api }: Pick<LiveWalk, "base" | "api">) =>
  async (
    method: string,
    path: string,
    body?: object,
    token?: string,
  ): Promise<unknown> => {
    if (token === undefined) {
      const mine = await api(method, path.replace(/^\/api\/v3/, ""), body);
      if (mine.status >= 300)
        throw new Error(`${method} ${path}: ${String(mine.status)}`);
      return mine.body;
    }
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    const text = await r.text();
    return text === "" ? undefined : JSON.parse(text);
  };

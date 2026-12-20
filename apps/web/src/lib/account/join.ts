// Adding a computer with a code, as Settings → Runners makes the code and says yes to the computer that
// answered it: auth's join client at the account the computer will belong to, on the viewer's seal. auth
// takes these only from a person signed in themselves, never on a token, and for an organization only from
// its owners (the wiki's How-a-persons-computer-runs-agents, "Joining with a code").
//
// Bounds, in subrequests: each call 1 (auth).

import * as JoinClient from "@githost/auth/join-client";
import type * as Join from "@githost/auth/join";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";

export type JoinView = Join.View;
export type JoinMade = Join.Made;

const onAccount = <T>(
  s: Services,
  what: string,
  f: (access: Parameters<typeof JoinClient.look>[0]) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(what);
    return f({
      AccountDomain: (await s.env()).AccountDomain,
      token: on ?? undefined,
    });
  });

/** A code for one computer, shown this once. */
export const makeJoin = (s: Services, accountId: number): Promise<JoinMade> =>
  onAccount(s, "auth join make", (a) => JoinClient.make(a, { accountId }));

/** How a code stands: 404 (thrown) once it has run out. */
export const lookJoin = (
  s: Services,
  accountId: number,
  id: string,
): Promise<JoinView> =>
  onAccount(s, "auth join look", (a) => JoinClient.look(a, { accountId }, id));

/** The page's yes, to the computer whose three words it showed. */
export const addJoin = (
  s: Services,
  accountId: number,
  id: string,
  words: string,
): Promise<JoinView> =>
  onAccount(s, "auth join add", (a) =>
    JoinClient.add(a, { accountId }, id, words),
  );

/** Not this computer: the code is done. */
export const refuseJoin = (
  s: Services,
  accountId: number,
  id: string,
): Promise<void> =>
  onAccount(s, "auth join refuse", (a) =>
    JoinClient.refuse(a, { accountId }, id),
  );

/** Installing githost-runner, and taking it off again (runner-download's release). */
export const INSTALL = "brew install githostai/tap/githost-runner";
export const UNINSTALL =
  "githost-runner leave && brew uninstall githost-runner";

/**
 * The command a person types on the computer: githost-runner installed, then joined with the code; `--host`
 * only where this githost isn't githost.ai.
 */
export const joinCommand = (origin: string, code: string): string =>
  origin === "https://githost.ai"
    ? `${INSTALL} && githost-runner join ${code}`
    : `${INSTALL} && githost-runner join --host ${origin} ${code}`;

/** A form's text field, "" for none or a file. */
const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/** What a join's page shows: the join, or that it's gone; and what a press said. */
export type JoinPage =
  | { readonly response: Response }
  | {
      readonly view: JoinView | null;
      readonly said: string | null;
      readonly status: number;
    };

/**
 * A join's page, its presses and its poll: `?poll=1` answers `{state}` for the page's script, POST
 * `action=add` (with the words it showed) or `action=refuse`. A join that's gone is `view: null`, 404.
 */
export async function joinPage(
  s: Services,
  accountId: number,
  id: string,
  request: Request,
  url: URL,
): Promise<JoinPage> {
  const gone = (e: unknown): boolean =>
    e instanceof HttpError && (e.status === 404 || e.status === 403);
  if (request.method === "GET" && url.searchParams.get("poll") === "1") {
    let state = "gone";
    try {
      state = (await lookJoin(s, accountId, id)).state;
    } catch (e) {
      if (!gone(e)) throw e;
    }
    return {
      response: new Response(JSON.stringify({ state }), {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      }),
    };
  }
  let said: string | null = null;
  try {
    if (request.method === "POST") {
      const form = await request.formData();
      const action = text(form, "action");
      if (action === "add")
        return {
          view: await addJoin(s, accountId, id, text(form, "words")),
          said: null,
          status: 200,
        };
      if (action === "refuse") {
        await refuseJoin(s, accountId, id);
        said =
          "Not added. The code is used up, and nothing on that computer changed.";
      }
    }
    return { view: await lookJoin(s, accountId, id), said, status: 200 };
  } catch (e) {
    if (!gone(e)) {
      if (e instanceof HttpError && e.status < 500)
        return { view: null, said: e.message, status: e.status };
      throw e;
    }
    return { view: null, said, status: said === null ? 404 : 200 };
  }
}

// Adding a computer with a code, as Settings → Computers makes the code and says yes to the computer that
// answered it: auth's join client at the account the computer will belong to, on the viewer's seal. auth
// takes these from a person signed in themselves (here) or on their own full-access token (the API, or a
// browser it opened; neither is shown the words, so its yes brings them typed), and for an organization only from its owners (docs/contributing/runners.md, "Joining a computer").
//
// Bounds, in subrequests: each call 1 (auth). Adding one with other people named looks them up first, 2 at
// most (the directory).

import * as JoinClient from "@githost/auth/join-client";
import * as RunnerClient from "@githost/auth/runner-client";
import type * as Join from "@githost/auth/join";
import { accountsByLogins, agentsByLogins } from "@githost/directory/read";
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

/** The page's yes, to the computer whose three words it showed, and who else may start agents on it, and what to call it. */
export const addJoin = (
  s: Services,
  accountId: number,
  id: string,
  yes: {
    readonly words: string;
    readonly others: readonly number[];
    readonly name: string;
  },
): Promise<JoinView> =>
  onAccount(s, "auth join add", (a) =>
    JoinClient.add(a, { accountId }, id, yes),
  );

/** The most people and agents one yes names (auth's Join.MAX_OTHERS). */
export const MAX_OTHERS = 10;

/**
 * The people and agents a person typed, by login with spaces or commas between: their ids, or a sentence saying
 * what to change. One that isn't right and none is added, since who may run things here is not to be guessed.
 */
export async function othersNamed(
  s: Services,
  typed: string,
): Promise<{ readonly ids: number[] } | { readonly wrong: string }> {
  const logins = [
    ...new Set(
      typed
        .split(/[\s,]+/)
        .map((l) => l.replace(/^@/, "").toLowerCase())
        .filter((l) => l !== ""),
    ),
  ];
  if (logins.length === 0) return { ids: [] };
  if (logins.length > MAX_OTHERS)
    return {
      wrong: `Name at most ${String(MAX_OTHERS)} here. You can add more on the computer's own page.`,
    };
  const agents = logins.filter((l) => l.includes("/"));
  const people = logins.filter((l) => !l.includes("/"));
  const dir = await s.directory();
  if (people.length > 0) s.budget.spend("directory accounts by login");
  if (agents.length > 0) s.budget.spend("directory agents by login");
  const [byLogin, byName] = await Promise.all([
    accountsByLogins(dir, people),
    agentsByLogins(dir, agents),
  ]);
  const ids: number[] = [];
  for (const login of logins) {
    const person = byLogin.get(login);
    if (person?.type === "Organization")
      return {
        wrong: `${person.login} is an organization. Name its people or its agents instead.`,
      };
    const found = person ?? byName.get(login);
    if (found === undefined)
      return { wrong: `There's no person or agent called ${login}.` };
    ids.push(found.id);
  }
  return { ids };
}

/** Not this computer: the code is done. */
export const refuseJoin = (
  s: Services,
  accountId: number,
  id: string,
): Promise<void> =>
  onAccount(s, "auth join refuse", (a) =>
    JoinClient.refuse(a, { accountId }, id),
  );

/** Installing githost-runner, and taking it off again: install.sh on a Mac or Linux, which needs nothing there first,
 * or Homebrew for whoever has it; and install.ps1 in Windows' PowerShell, which lists it under Installed apps to uninstall there. */
export const INSTALL = "brew install githostai/tap/githost-runner";
export const UPGRADE_HOMEBREW = "brew upgrade githost-runner";
export const INSTALL_SCRIPT =
  "curl -fsSL https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.sh | sh";
export const INSTALL_WINDOWS =
  "irm https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.ps1 | iex";
export const UNINSTALL =
  "~/.local/bin/githost-runner leave && rm ~/.local/bin/githost-runner";
export const UNINSTALL_HOMEBREW =
  "githost-runner leave && brew uninstall githost-runner";

/** What installs githost-runner, and what runs it straight after: install.sh's folder may not be on the PATH yet. */
const INSTALLERS = {
  homebrew: `${INSTALL} && githost-runner`,
  script: `${INSTALL_SCRIPT} && ~/.local/bin/githost-runner`,
  powershell: `${INSTALL_WINDOWS}; githost-runner`,
} as const;

/**
 * The command a person types on the computer: githost-runner installed, then joined with the code; `--host`
 * only where this githost isn't githost.ai.
 */
export const joinCommand = (
  origin: string,
  code: string,
  by: keyof typeof INSTALLERS,
): string =>
  `${INSTALLERS[by]} join ${origin === "https://githost.ai" ? "" : `--host ${origin} `}${code}`;

/** A form's text field, "" for none or a file. */
const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/** The words alone, however they were typed: commas between them, or a full stop, mustn't cost a code. */
export const lettersOf = (typed: string): string =>
  typed.replace(/[^a-z]+/gi, " ").trim();

/**
 * Whether the computer a join added has connected yet: githost-runner there may have ended with an error of its own
 * straight after the yes, which nobody but its terminal would say. Null for a join with no computer, or one removed since.
 */
export async function connectedNow(
  s: Services,
  accountId: number,
  view: JoinView | null,
): Promise<boolean | null> {
  // Said yes to, and githost-runner hasn't come for its credential yet.
  if (view?.state === "adding") return false;
  const id = view?.runnerId ?? null;
  if (id === null || view?.state !== "added") return null;
  try {
    return await onAccount(s, "auth runner", async (a) => {
      const row = await RunnerClient.getRunner(a, { accountId }, id);
      return row.revokedAt === null ? row.online : null;
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  }
}

/** What a join's page shows: the join, or that it's gone; and what a press said. */
export type JoinPage =
  | { readonly response: Response }
  | {
      readonly view: JoinView | null;
      readonly said: string | null;
      readonly status: number;
      /** Who else was typed, when it has to be put right: shown again as it was. */
      readonly typed?: string | undefined;
      /** And the name typed for it. */
      readonly named?: string | undefined;
    };

/**
 * A join's page, its presses and its poll: `?poll=1` answers `{state}` for the page's script (`connected` once the computer added has been heard from), POST
 * `action=add` (with the words it showed or its person typed, who else may start agents there, and a name for it) or `action=refuse`. A join that's gone is `view: null`: 404, or 200 to a press.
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
      const view = await lookJoin(s, accountId, id);
      state =
        (await connectedNow(s, accountId, view)) === true
          ? "connected"
          : view.state;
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
      if (action === "add") {
        const typed = text(form, "others");
        const named = text(form, "name");
        /** What was typed has to be put right: nothing is added, and it's shown again as it was. */
        const again = async (wrong: string): Promise<JoinPage> => ({
          view: await lookJoin(s, accountId, id),
          said: `Not added yet. ${wrong}`,
          status: 422,
          typed,
          named,
        });
        const others = await othersNamed(s, typed);
        if ("wrong" in others) return await again(others.wrong);
        try {
          return {
            view: await addJoin(s, accountId, id, {
              words: lettersOf(text(form, "words")),
              others: others.ids,
              name: named,
            }),
            said: null,
            status: 200,
          };
        } catch (e) {
          // The words were right, and the name is another computer's.
          if (e instanceof HttpError && e.status === 422)
            return await again(e.message);
          if (!gone(e)) throw e;
          // Its code, ended by the wrong words, still says which computer answered it: the page names that one.
          const after = await lookJoin(s, accountId, id);
          return {
            view: after.state === "refused" ? after : null,
            said: null,
            status: 200,
          };
        }
      }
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
    // A press the code didn't outlive is answered by this page, 200: it says the code is done. As a 404 it would be taken
    // for a save that was lost, and offered to be sent again (lib/kept-words.ts).
    return { view: null, said, status: request.method === "POST" ? 200 : 404 };
  }
}

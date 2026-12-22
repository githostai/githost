// What an agent is working on, in a line for somebody it asks for a key: its goal's words, or its issue's title.
//
// Bounds, in subrequests: 3 (the agent by login, its goal, and what its issue is to the viewer).
import * as GoalClient from "@githost/auth/goal-client";
import { agentsByLogins } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { issuePath } from "../format";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { refKey } from "../status-refs";
import { onAccount } from "./sessions";

export interface WorkingOn {
  readonly text: string;
  /** Its issue, where the viewer may read it. */
  readonly issue: { readonly href: string; readonly name: string } | null;
}

/** Most of a goal's words shown: about two lines at 390. */
const CUT = 120;

/**
 * The goal of the agent `login` as the viewer may read it. Null where it has none, the viewer isn't told it, or it
 * can't be read now: the page says nothing then. An issue the viewer can't read isn't named, nor said to exist.
 */
export async function workingOn(
  s: Services,
  login: string,
): Promise<WorkingOn | null> {
  try {
    s.budget.spend("directory agents by login");
    const id = (await agentsByLogins(await s.directory(), [login])).get(
      login.toLowerCase(),
    )?.id;
    if (id === undefined) return null;
    const { goal } = await onAccount(s, "auth goal", (a) =>
      GoalClient.getGoal(a, { accountId: id }),
    );
    if (goal === null) return null;
    const { sentence, issue } = goal;
    const at =
      issue === null ? null : { repo: issue.repository, number: issue.number };
    const read =
      at === null
        ? null
        : ((await readStatusLinks(s, [{ text: "", issue: at }])).get(
            refKey(at),
          ) ?? null);
    const name = at === null ? "" : `${at.repo}#${String(at.number)}`;
    const own = sentence?.trim() ?? "";
    // Set as an issue alone, its words are only that issue's name.
    const said = own === name ? (read?.title ?? "") : own;
    if (said === "") return null;
    return {
      text: said.length > CUT ? `${said.slice(0, CUT - 1).trimEnd()}…` : said,
      issue:
        at === null || read === null
          ? null
          : { href: issuePath(at.repo, at.number), name },
    };
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

// What somebody asked an agent for, asked again of a new one (githost#1130). The link names the request, `?again=` the agent
// and when it was asked, so nobody's words are left in an address: they're read here as the reader, and only where the reader
// set that goal.
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { agentShown, orgAgentsSettingsPath, settingsPath } from "../format";
import type { Services } from "../services/request";
import type { HeaderFacts } from "./agent-header";
import { againAsked, againRef, againWords } from "./again-words";
import { goalsOf } from "./goals-of";
import { onTenant } from "./on-tenant";
import { agentNamed, onAccount } from "./sessions";

/** How many acts are read to find its words: they come before each time it was called done and answered. */
const ACTS = 50;

export interface AskedAgain {
  /** The request, as the next form names it. */
  readonly ref: string;
  /** Its sentence. */
  readonly sentence: string;
  /** All that goes in the box: the sentence, its brief, and what the first agent last said about it. */
  readonly words: string;
  /** The brief was too long for the box. */
  readonly briefLeft: boolean;
  /** Whom it was asked of first. */
  readonly of: string;
}

/**
 * Where a new agent is asked for `ref`: among its organization's for whoever manages those, and the reader's own
 * otherwise. `repo` is where the first one works, if that's one place.
 */
export function askAgainPath(
  { agent, may }: Pick<HeaderFacts, "agent" | "may">,
  ref: string,
  repo: string | null = null,
): string {
  const q = { new: "1", again: ref, ...(repo === null ? {} : { repo }) };
  return agent.ownerType === "Organization" && may.manages
    ? orgAgentsSettingsPath(agent.owner, q)
    : `${settingsPath("agents")}?${new URLSearchParams(q)}`;
}

/**
 * What `typed` names, where the reader asked it themselves; null for anything else, an issue included, which is given to
 * another agent there. A read that fails leaves the form empty, as if it had been opened by itself.
 *
 * Bounds, in subrequests: the directory 1, its goals 1, what it said then 1.
 */
export async function askedAgain(
  s: Services,
  typed: string | null,
): Promise<AskedAgain | null> {
  const asked = againAsked(typed);
  if (asked === null || s.viewerId === null) return null;
  const { login, setAt } = asked;
  try {
    const agent = await agentNamed(s, login, "retired-too");
    const history = await onAccount(
      s,
      "auth goal history",
      (a): Promise<Goal.History> =>
        GoalClient.goalHistory(
          a,
          { accountId: agent.id },
          { before: null, set_at: setAt, limit: ACTS },
        ),
    );
    const goal = goalsOf(history.acts, history.next, history.newest).goals.find(
      (g) => g.setAt === setAt,
    );
    const sentence = goal?.sentence?.trim() ?? "";
    if (
      goal === undefined ||
      goal.setBy !== s.viewerId ||
      goal.issue !== null ||
      sentence === ""
    )
      return null;
    const said = await onTenant(s, "tenant said during", (on) =>
      Tenant.saidDuring(
        on,
        { tenantId: agent.ownerId },
        { of: agent.id, from: setAt, to: setAt },
      ),
    ).catch((e: unknown) => {
      console.error(failureLine("asked again: what it said", e));
      return null;
    });
    const of = agentShown(agent.login, agent.login.split("/")[0]);
    return {
      ref: againRef(agent.login, setAt),
      sentence,
      of,
      ...againWords({
        sentence,
        body: goal.body ?? "",
        said: said?.find((x) => x.setAt === setAt)?.text ?? null,
        of,
      }),
    };
  } catch (e) {
    if (!(e instanceof HttpError && e.status < 500))
      console.error(failureLine("asked again: couldn't be read", e));
    return null;
  }
}

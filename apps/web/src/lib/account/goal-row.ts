// An agent's goal, acted on from its row in a list of what agents said (/agents, an organization's
// Agents tab, components/agents/GoalBeside.astro):
//
// - answering an agent that says it's done: "Done", with a few words if its reader has any, or "Not yet" with what's
//   missing, which the agent reads and the goal keeps (POST /goal/calls, one call);
// - changing its goal, or setting its next one after Done (auth's PUT /goal). A change keeps the
//   issue the goal had unless its words begin with another, and its brief unless the form edits it, so it reads them first (GET /goal,
//   two calls in all). A next goal is its sentence alone.
//
// Done closes the goal's issue too where its form's box is ticked (githost#1142), as whoever pressed it: repo decides
// whether they may. auth decides who may do either. The page redirects back to the agent's row, opened.
import * as GoalClient from "@githost/auth/goal-client";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { agentShown } from "../format";
import { wasOf } from "../edit-conflict";
import { formText } from "../form";
import { parseGoal } from "../goal";
import type { Services } from "../services/request";
import { closeIssue } from "./close-issue";

/**
 * What came of an act on a goal, for its row to say: it went, it was refused, a Not yet said no why,
 * or a goal had no words or too many.
 */
export type GoalCalled =
  | "sent"
  | "refused"
  | "no-reason"
  | "no-sentence"
  | "too-long"
  /** Somebody changed it since the form opened: nothing saved, both versions shown. */
  | "changed";

/** What came of it, for whose row, with the words a refused goal had so its form keeps them. */
export interface GoalActed {
  readonly agent: string;
  readonly called: GoalCalled;
  readonly typed?: string | undefined;
  /** The brief as it was written, with a change refused. */
  readonly typedBody?: string | undefined;
  /** An answer: which one went, or which said no why. A goal set has none. */
  readonly verdict?: "done" | "not_yet" | undefined;
  /** When an answer went, just now; undefined for a goal set, and where that's longer ago or isn't known. */
  readonly at?: number | undefined;
  /** Done closed the goal's issue too, as its form's box said. */
  readonly closed?: true | undefined;
}

/**
 * How near to now an address may say an answer went, in ms, either way since two machines' clocks differ. The list is
 * only a moment behind, and a link believed for longer could tell its reader they'd said Done when nobody had.
 */
const JUST_NOW = 60_000;

/** How long a goal's sentence may be (auth's Goal.MAX_SENTENCE, a session's goal text). */
export const GOAL_SENTENCE_MAX = 2_000;

const accessOf = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** The agent the form names, by id; null where it names none. */
function agentOf(form: FormData): number | null {
  const id = Number(formText(form, "agent"));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A refusal auth gives (not theirs, the goal gone or changed) said on the row; anything else throws. */
async function refusedAs<T>(
  run: () => Promise<T>,
  refused: () => GoalActed,
): Promise<GoalActed | null> {
  try {
    await run();
    return null;
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500)
      return refused();
    throw e;
  }
}

/** Sends an answer: Done, or Not yet with its reason. */
async function callGoal(s: Services, form: FormData): Promise<GoalActed> {
  const agent = formText(form, "login");
  const id = agentOf(form);
  const verdict = formText(form, "verdict");
  const said = formText(form, "reason").trim();
  // What githost adds to the reader's words, where a page wrote some for them (AskOnline.astro): never in place of theirs.
  const besides = formText(form, "besides").trim();
  const reason = said === "" || besides === "" ? said : `${said}\n\n${besides}`;
  // The goal as the reader saw it: one set anew since then refuses the answer (409), said on the row.
  const seen = formText(form, "version");
  const version = /^\d{1,15}$/.test(seen) ? Number(seen) : null;
  // What the form named as still asked, which Done closes (githost/githost#1075): never anything asked since.
  const questions =
    verdict === "done"
      ? form.getAll("ends").filter((q): q is string => typeof q === "string")
      : [];
  if (id === null || (verdict !== "done" && verdict !== "not_yet"))
    return { agent, called: "refused" };
  // Not yet says what's missing (auth requires it). Done needn't prove anything, but where its words are kept elsewhere too.
  if (
    reason === "" &&
    (verdict === "not_yet" || formText(form, "needs") === "words")
  )
    return { agent, called: "no-reason", verdict };
  const refused = await refusedAs(
    () =>
      s.withSeal(async (on) => {
        s.budget.spend("auth goal call");
        return GoalClient.callGoal(
          await accessOf(s, on),
          { accountId: id },
          { verdict, reason, version, questions },
        );
      }),
    () => ({ agent, called: "refused" }),
  );
  if (refused !== null) return refused;
  const issue = formText(form, "closes");
  const closed =
    verdict === "done" && issue !== "" && (await closedToo(s, issue));
  return {
    agent,
    called: "sent",
    verdict,
    at: Date.now(),
    ...(closed ? { closed: true as const } : {}),
  };
}

/** Closes `issue` after a Done that went (2 calls). Whatever stops it, the answer stands, and the page says that the issue is still open. */
async function closedToo(s: Services, issue: string): Promise<boolean> {
  try {
    return (await closeIssue(s, issue)) === null;
  } catch (e) {
    console.error(failureLine("goal's issue not closed", e));
    return false;
  }
}

/** Whether a goal's sentence is an issue's name, or begins with one. */
const leadsWithIssue = (sentence: string): boolean => {
  const goal = parseGoal(sentence);
  return goal !== null && goal !== undefined && "repo" in goal;
};

/** A goal's sentence as it's kept: one line, with its spaces evened. */
const oneLine = (text: string): string => text.trim().replace(/\s+/g, " ");

/** Sets its goal: a change keeps what the goal had besides its sentence; a next goal is the sentence alone. */
async function setGoal(s: Services, form: FormData): Promise<GoalActed> {
  const agent = formText(form, "login");
  const id = agentOf(form);
  const typed = formText(form, "sentence");
  const sentence = oneLine(typed);
  const keep = formText(form, "keep") === "1";
  // The brief, where the form edits it (a page that read it); otherwise a change keeps it as it is.
  const written =
    formText(form, "brief") === "1" ? formText(form, "body") : null;
  const typedBody = written ?? undefined;
  if (id === null) return { agent, called: "refused" };
  if (sentence === "")
    return { agent, called: "no-sentence", typed, typedBody };
  if (sentence.length > GOAL_SENTENCE_MAX)
    return { agent, called: "too-long", typed, typedBody };
  // Set once a change finds the goal changed since its form opened, after what that form showed.
  let changed = false;
  const refused = await refusedAs(
    () =>
      s.withSeal(async (on) => {
        const access = await accessOf(s, on);
        const ref = { accountId: id };
        // The goal as it is now: a change keeps its brief and issue, and any form that says what it
        // showed (a change, or a next goal after the one it showed was met) is checked against it.
        const read = keep || wasOf(form, "sentence") !== undefined;
        if (read) s.budget.spend("auth goal");
        const now = read ? (await GoalClient.getGoal(access, ref)).goal : null;
        // A brief the reader can't read can't be kept: auth refuses whoever may set it none.
        if (keep && now !== null && now.body === null)
          throw new HttpError({
            status: 403,
            message: "Its brief isn't yours to read",
          });
        // Somebody set or changed the goal since this form showed it: nothing replaces their words
        // unseen. The page shows both, and saving again goes ahead on purpose.
        if (
          now !== null &&
          (clashes(form, "sentence", sentence, now.sentence ?? "") ||
            (written !== null &&
              clashes(form, "body", written, now.body ?? "")))
        ) {
          changed = true;
          throw new HttpError({ status: 409, message: "It changed since" });
        }
        const body = keep ? (written ?? now?.body ?? "") : "";
        // One the new words begin with takes the place of the one it had: auth finds it in them.
        const issue =
          keep && !leadsWithIssue(sentence) ? (now?.issue ?? null) : null;
        s.budget.spend("auth set goal");
        return GoalClient.setGoal(access, ref, {
          goal: { sentence, body, issue },
        });
      }),
    () => ({
      agent,
      called: changed ? "changed" : "refused",
      typed,
      typedBody,
    }),
  );
  return refused ?? { agent, called: "sent" };
}

/**
 * Whether `field` was changed both here and, since the form showed it (`<field>_was`), by somebody
 * else, to something other than what this sends.
 */
function clashes(
  form: FormData,
  field: string,
  sends: string,
  stored: string,
): boolean {
  const was = wasOf(form, field);
  if (was === undefined) return false;
  const even =
    field === "sentence"
      ? oneLine
      : (t: string) => t.replace(/\r\n?/g, "\n").trim();
  return even(was) !== even(stored) && even(sends) !== even(stored);
}

/**
 * A page's POST about a goal, and its `?answered=` (/agents, an organization's Agents tab, an agent's
 * page): one that went is a 303 to `back` with `answered=` (the page opens the goal again) and the
 * goal's place, `#a-<agent>` (a list's row) unless `at` says; one that didn't is the page again,
 * saying why beside the goal. `back` is the page's address with params, as it's open (its `before`).
 * `form` is the POST's, read once by the page (null for a GET): one about something else is null here,
 * for the page's own.
 */
export async function goalAnswer(
  s: Services,
  form: FormData | null,
  url: URL,
  back: (params: Record<string, string>) => string,
  at: (agent: string) => string = (agent) =>
    `#a-${agentShown(agent, agent.slice(0, agent.indexOf("/")))}`,
): Promise<{ readonly redirect: string } | GoalActed | null> {
  const before = url.searchParams.get("before");
  const paged = before === null ? {} : { before };
  if (form === null) {
    const answered = url.searchParams.get("answered");
    const verdict = url.searchParams.get("verdict");
    const at = Number(url.searchParams.get("answered_at"));
    return answered === null
      ? null
      : {
          agent: answered,
          called: "sent",
          verdict:
            verdict === "done" || verdict === "not_yet" ? verdict : undefined,
          at: Math.abs(Date.now() - at) <= JUST_NOW ? at : undefined,
        };
  }
  const action = formText(form, "action");
  if (action !== "goal-call" && action !== "goal-set") return null;
  const c =
    action === "goal-call" ? await callGoal(s, form) : await setGoal(s, form);
  if (c.called !== "sent") return c;
  const gone = { ...paged, answered: c.agent };
  return {
    redirect: `${back({
      ...gone,
      ...(c.verdict === undefined ? {} : { verdict: c.verdict }),
      ...(c.at === undefined ? {} : { answered_at: String(c.at) }),
      ...(c.closed === true ? { closed: "1" } : {}),
    })}${at(c.agent)}`,
  };
}

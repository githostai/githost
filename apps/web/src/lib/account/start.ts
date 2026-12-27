// Starting an agent from its page (program design picture start-agent.html): what it should do, where
// it runs (githost's containers on its owner's Claude credential, a Codespaces secret, or a computer of the owner's),
// and its budget. A start is two calls in turn: the budget, the start. A refusal comes back beside what
// it's about, with everything typed kept.
//
// Bounds, in subrequests: claudeHere 1; startPost at most 9: the agent by its login 1, whether it opens its goal's
// repository 1, whether the viewer reads that 1, adding the agent there 1, its role 1 (2 in another repository), the
// budget 1, where it runs 1 and the start 1. With no goal typed, the one it has 1, in place of the first three about one. A failed one draws the Sessions tab after them, in the same page's limit.

import * as ClaudeClient from "@githost/auth/claude-client";
import type { Read as GoalView } from "@githost/auth/goal";
import * as GoalClient from "@githost/auth/goal-client";
import { HttpError } from "@githost/lib/http-error";
import { amountWords, dollars } from "../amounts";
import type { Services } from "../services/request";
import { postedRunsOn } from "../runs-on";
import {
  goalRepo,
  repoTyped,
  roleWrong,
  rolesUnread,
  type RolesHere,
} from "../roles";
import { goalOfAsk, parseGoal, type Goal } from "../goal";
import {
  choiceOf,
  IN_CODESPACES,
  ON_GITHOST,
  overflowWords,
  type ClaudeHere,
} from "../where";
import {
  type ComputerWaits,
  heldWords,
  isComputerWaits,
  leftFilesWords,
} from "@githost/lib/held-words";
import { choosePlace } from "./place";
import { agentAct, type Acted } from "./profile";
import { addKnown } from "./agents";
import { opens } from "./goal-opens";
import { addRole, nowHas } from "./may-do";
import { readableRepo, rolesOf } from "./roles";
import { agentNamed } from "./sessions";

export { amountWords, dollars };

/** null where auth doesn't show it to the viewer, so the form offers computers only. */
export async function claudeHere(
  s: Services,
  accountId: number,
  /** `new`: one not made yet. */
  agentId: number | "new" | null = null,
): Promise<ClaudeHere | null> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth claude");
      return ClaudeClient.here(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId },
        agentId,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    if (e instanceof HttpError && e.status === 503)
      return { containers: true, credential: { state: "unsure" } };
    throw e;
  }
}

/** What the form was sent with, as it's shown again after a refusal. */
export interface StartValues {
  readonly what: string;
  readonly goal: string;
  readonly where: string;
  readonly amount: string;
  /** "" where left as it is. */
  readonly model: string;
  readonly effort: string;
  /** A model typed by name, which goes before the one selected. */
  readonly modelName: string;
  /** "" for none. */
  readonly role: string;
  /** The repository the role is in. */
  readonly program: string;
}

/** Why it didn't start, and beside which field the words go. */
export interface StartRefusal {
  readonly why: string;
  /**
   * The repository of the issue it was given, which it can't open and the viewer can (githost#1002): the form then
   * offers to add the agent there in the same press, at the role chosen.
   */
  readonly addTo?: string | undefined;
  readonly at: "goal" | "role" | "amount" | "form";
}

/** The agent, and what's left of its budget as the form showed it. */
export interface StartFor {
  readonly agent: string;
  /** What it may still spend of a budget of its own, in dollars; null with none. */
  readonly left: number | null;
  /** Its budget whole, as the form showed it, in dollars; null with none. */
  readonly was: number | null;
}

export type StartOutcome =
  | {
      readonly started: true;
      readonly session: string | null;
      readonly where: string;
      /** How it went, for the session's page. */
      readonly said: string;
      /** It waits for somewhere to run, and starts by itself then. */
      readonly later: boolean;
      /** What it waits for on its computer, which the session's page says with the computer's name (heldWords). */
      readonly waits: ComputerWaits | null;
    }
  | {
      readonly started: false;
      readonly values: StartValues;
      readonly refused: StartRefusal;
      /** The roles read for what was sent, for the form to offer again; undefined where none were. */
      readonly roles: RolesHere | undefined;
      readonly status: number;
    };

/** How the agent goes by in sentences: its name without its owner's. */
const shortOf = (agent: string): string => agent.slice(agent.indexOf("/") + 1);

/** Cents up: its budget, as the form offers it. */
export const centsUp = (n: number): number => Math.ceil(n * 100 - 1e-6) / 100;

/** What a start came to: where it is, and when it begins. */
export function startedWords(
  agent: string,
  r: Pick<
    Acted,
    "place" | "overflowed" | "waits" | "startWaits" | "on" | "filesIn"
  >,
): string {
  if (r.startWaits !== null)
    return `${agent} hasn't started yet: ${r.startWaits.why.replace(/\.$/, "")}. It starts by itself, on what you asked, once that's done.`;
  const began = beganWords(agent, r);
  return r.filesIn === null
    ? began
    : `${began} ${leftFilesWords(r.filesIn.name)}`;
}

function beganWords(
  agent: string,
  r: Pick<Acted, "place" | "overflowed" | "waits" | "on">,
): string {
  if (r.place === "githost")
    return r.overflowed === null
      ? `Started. ${agent} starts on githost in a minute or so.`
      : `Started on githost, ${overflowWords(r.overflowed)}. ${agent} starts in a minute or so.`;
  if (r.overflowed !== null)
    return `Started on another of your computers, ${overflowWords(r.overflowed, true)}. ${agent} keeps its goal and role but not what it was saying, and starts in a few seconds.`;
  if (r.on?.kind === "codespace") {
    const name = r.on.name ?? "its codespace";
    if (r.waits === null) return `Started. ${agent} starts in ${name}.`;
    return heldWords({
      on: "codespace",
      name,
      waking: r.waits === "offline",
      standingBy: r.waits !== "not-standing-by",
      signedIn: r.waits !== "sign-in",
      full: r.waits === "full",
      stopped: r.waits === "stopped",
      limited: r.waits === "limit",
    }).line;
  }
  if (isComputerWaits(r.waits))
    // Whoever presses Start is a person, whose start waits however long it takes (githost/githost#1156).
    return heldWords({
      on: "computer",
      name: "its computer",
      waits: r.waits,
      lasts: true,
    }).line;
  return `Started. ${agent} starts when its computer takes it, in a few seconds.`;
}

/**
 * What a start with words and no goal typed sets the agent on. What a person asks for is its goal, so that Home lists it
 * among what they asked for, and its page leads with it: as its first message alone, a new reader asked for something and
 * never found it again (githost#1130). An agent that has a goal keeps it, and hears the words with the start. `again`:
 * the form showed them what they had asked last time, which never began, so what they send now takes its place.
 */
async function askedIn(
  s: Services,
  agent: string,
  what: string,
  again: boolean,
): Promise<{ readonly goal: Goal | null; readonly message: string | null }> {
  const asked = goalOfAsk(what);
  if (asked === null) return { goal: null, message: null };
  const { id } = await agentNamed(s, agent);
  let has: GoalView["goal"];
  try {
    ({ goal: has } = await s.withSeal(async (on) => {
      s.budget.spend("auth goal");
      return GoalClient.getGoal(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: id },
      );
    }));
  } catch (e) {
    // Not told what it's on, nothing takes that away: the start judges whether they may start it at all.
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return { goal: null, message: what };
  }
  return has === null || (again && has.setBy === s.viewerId)
    ? { goal: asked.goal, message: asked.brief }
    : { goal: null, message: what };
}

/**
 * The start form's POST: the budget, then the start. Throws what
 * isn't a refusal (a 5xx) for the page's error.
 */
export async function startPost(
  s: Services,
  to: StartFor,
  form: FormData,
): Promise<StartOutcome> {
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const values: StartValues = {
    what: field("message"),
    goal: field("goal"),
    where: field("where"),
    amount: field("amount"),
    model: field("model"),
    effort: field("effort"),
    modelName: field("model-name"),
    role: field("role"),
    program: field("program"),
  };
  let roles: RolesHere | undefined;
  // Its role and its goal are mostly in one repository, looked up once.
  const looked = new Map<string, ReturnType<typeof readableRepo>>();
  const repoNamed = (name: string): ReturnType<typeof readableRepo> => {
    const found = looked.get(name.toLowerCase()) ?? readableRepo(s, name);
    looked.set(name.toLowerCase(), found);
    return found;
  };
  const refuse = (refused: StartRefusal, status = 422): StartOutcome => ({
    started: false,
    values,
    refused,
    roles,
    status,
  });
  const amount = dollars(values.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    return refuse({
      why: "A budget is a number of dollars above zero, as 20 or 12.50.",
      at: "amount",
    });
  if (to.left !== null && amount < centsUp(to.left) - 1e-6)
    return refuse({
      why: `${to.agent} has ${amountWords(centsUp(to.left))} of its budget left, so its budget can't be less here.`,
      at: "amount",
    });
  const goal: Goal | null | undefined = parseGoal(values.goal);
  if (goal === undefined)
    return refuse({
      why: "An issue is owner/repo#12, with words after it if you like; or say what it's for in words, up to 2,000 characters.",
      at: "goal",
    });
  const runsOn = postedRunsOn(form);
  if (runsOn.wrong !== null)
    return refuse({ why: `${runsOn.wrong}.`, at: "form" });
  // Pressed with nothing to run it on: no place is named, so it starts wherever there's a way first (githost#870).
  const anywhere = field("anywhere") !== "";
  const where = values.where === "" ? ON_GITHOST : values.where;
  const choice = anywhere ? null : choiceOf(where);
  if (choice === null && !anywhere)
    return refuse({ why: "Choose where it runs.", at: "form" });
  // The role is read before anything is done, so one that isn't there is said here rather than by a
  // start that failed; the start reads it again.
  const program =
    values.program === "" ? goalRepo(values.goal) : repoTyped(values.program);
  if (values.role !== "") {
    const at = program === null ? undefined : await repoNamed(program);
    roles =
      program === null
        ? rolesUnread(
            values.program,
            "Say which repository the role is in, as owner/repo.",
          )
        : ((at === undefined ? null : await rolesOf(s, at)) ??
          rolesUnread(
            program,
            `There's no repository ${program} you can read.`,
          ));
    const wrong = roleWrong(roles, values.role);
    if (wrong !== null) return refuse({ why: wrong, at: "role" });
  }
  // An issue it can't open is work it can't do, so that's said before anything is given (githost#1002).
  let joined = "";
  if (
    goal !== null &&
    "repo" in goal &&
    !(await opens(s, to.agent, goal.repo))
  ) {
    // Only what the form showed: the role, and the repository it said that role is in.
    const role =
      field("add-to").toLowerCase() === goal.repo.toLowerCase()
        ? addRole(field("gives"))
        : undefined;
    const there = await repoNamed(goal.repo);
    // One the viewer can't read is answered as one that isn't there.
    if (there === undefined)
      return refuse({
        why: `There's no repository ${goal.repo} you can read.`,
        at: "goal",
      });
    if (role === undefined)
      return refuse({
        why: `${shortOf(to.agent)} can't open ${goal.repo}: it has no access there.`,
        at: "goal",
        addTo: goal.repo,
      });
    const r = await addKnown(s, to.agent, [there], role);
    if (r.added.length === 0)
      return refuse({
        why: `${shortOf(to.agent)} can't open ${goal.repo}, and wasn't added there: ${r.refused[0]?.why ?? "its access changed as you pressed. Try again"}`.replace(
          /\.?$/,
          ".",
        ),
        at: "goal",
      });
    joined = `${nowHas(shortOf(to.agent), role, r.added)}. `;
  }
  const on =
    goal === null
      ? await askedIn(s, to.agent, values.what, field("asked-before") !== "")
      : { goal, message: values.what === "" ? null : values.what };
  // The money goes first, so whatever refuses after it says that it went, once it has said why.
  let added: number | null = null;
  const didnt = (why: string): StartOutcome =>
    refuse({
      why:
        added === null
          ? `${joined}${to.agent} didn't start: ${why}.`
          : `${joined}${to.agent} didn't start: ${why}. Its budget has the ${amountWords(added)} you gave it.`,
      at: "form",
    });
  try {
    // A start takes no budget, and an agent with none runs unlimited: the budget first.
    const more = to.left === null ? amount : amount - centsUp(to.left);
    if (more > 0) {
      const adding = Math.round(more * 100) / 100;
      await agentAct(s, to.agent, {
        kind: "fund",
        dollars: adding,
        // From a form left open, or gone back to, since the budget changed (a start that failed keeps what
        // it was given), the same dollars would be added twice: auth adds nothing, and this one is asked again.
        was: to.was,
      });
      added = adding;
    }
    // Kept for its next starts, where the form offered a choice. Someone who may start it but not choose for
    // it has it for this one, which can name one place and no more.
    const kept =
      choice !== null &&
      field("choose") !== "" &&
      (await choosePlace(s, to.agent, choice));
    if (
      choice !== null &&
      !kept &&
      choice.runner === null &&
      choice.place !== "githost" &&
      choice.place !== "codespaces"
    )
      return didnt(
        "only its owner can leave open which place it runs. Choose one computer, or githost",
      );
    // Kept, the start goes by the choice. Otherwise it names the place the form showed: a computer, or
    // "githost", the agent's own container, or auth's refusal saying why (no credential, none here).
    const named =
      choice === null
        ? null
        : choice.place === "githost"
          ? ON_GITHOST
          : choice.place === "codespaces"
            ? IN_CODESPACES
            : choice.runner;
    const r = await agentAct(s, to.agent, {
      kind: "start",
      runner: kept ? null : named,
      goal: on.goal,
      message: on.message,
      model: runsOn.model,
      effort: runsOn.effort,
      // With no role on the form, it goes on in the one it had, if it had one.
      role:
        values.role !== "" && program !== null
          ? { program, role: values.role }
          : form.has("role")
            ? null
            : undefined,
    });
    return {
      started: true,
      session: r.session,
      where,
      said: `${joined}${startedWords(to.agent, r)}`,
      later: r.startWaits !== null,
      waits:
        r.on?.kind !== "codespace" && isComputerWaits(r.waits) ? r.waits : null,
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (added === null && e.status === 409 && e.type === "changed")
      return refuse(
        {
          why: `${joined}${to.agent}'s budget changed since you opened this, so nothing was added and it didn't start. Check its budget, then start it.`,
          at: "form",
        },
        409,
      );
    const why = e.message.replace(/\.$/, "");
    // Said after a colon; the others begin with a name.
    return didnt(
      e.type === "no-codespace"
        ? why.charAt(0).toLowerCase() + why.slice(1)
        : why,
    );
  }
}

// Starting an agent from its page (program design picture start-agent.html): what it should do, where
// it runs (githost's containers on its owner's Claude credential, a Codespaces secret, or a computer of the owner's),
// and its budget. A start is two calls in turn: the budget, the start. A refusal comes back beside what
// it's about, with everything typed kept.
//
// Bounds, in subrequests: claudeHere 1; startPost at most 8 (the role 2; the budget 2; where it
// runs 2; the start 2).

import * as ClaudeClient from "@githost/auth/claude-client";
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
import { parseGoal, type Goal } from "../sessions";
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
import { rolesIn } from "./roles";
import { writeToAgent } from "./write-to";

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
    return heldWords({ on: "computer", name: "its computer", waits: r.waits })
      .line;
  return `Started. ${agent} starts when its computer takes it, in a few seconds.`;
}

/**
 * Start, pressed before there's anything to run it on (githost#870): the budget, then what it should do as a message, which
 * starts it by itself once there's a way. At most 6 calls: the budget 2, the message's own.
 */
export async function startLater(
  s: Services,
  to: StartFor,
  form: FormData,
): Promise<StartOutcome | "waits"> {
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const refuse = (why: string, at: StartRefusal["at"]): StartOutcome => ({
    started: false,
    values: {
      what: field("message"),
      goal: "",
      where: "",
      amount: field("amount"),
      model: "",
      effort: "",
      modelName: "",
      role: "",
      program: "",
    },
    refused: { why, at },
    roles: undefined,
    status: 422,
  });
  const amount = dollars(field("amount"));
  if (!Number.isFinite(amount) || amount <= 0)
    return refuse(
      "A budget is a number of dollars above zero, as 20 or 12.50.",
      "amount",
    );
  if (field("message") === "")
    return refuse("Say what it should do, then press Start.", "form");
  try {
    const more = to.left === null ? amount : amount - centsUp(to.left);
    if (more > 0)
      await agentAct(s, to.agent, {
        kind: "fund",
        dollars: Math.round(more * 100) / 100,
        was: to.was,
      });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return refuse(
      e.status === 409 && e.type === "changed"
        ? `${to.agent}'s budget changed since you opened this, so nothing was added and nothing was sent. Check its budget, then press Start.`
        : `Nothing was sent: ${e.message.replace(/\.$/, "")}.`,
      "form",
    );
  }
  const words = new FormData();
  words.set("action", "message");
  words.set("text", field("message"));
  const sent = await writeToAgent(s, to.agent, words);
  return sent !== null && "failed" in sent
    ? refuse(sent.failed, "form")
    : "waits";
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
  const where = values.where === "" ? ON_GITHOST : values.where;
  const choice = choiceOf(where);
  if (choice === null)
    return refuse({ why: "Choose where it runs.", at: "form" });
  // The role is read before anything is done, so one that isn't there is said here rather than by a
  // start that failed; the start reads it again.
  const program =
    values.program === "" ? goalRepo(values.goal) : repoTyped(values.program);
  if (values.role !== "") {
    roles =
      program === null
        ? rolesUnread(
            values.program,
            "Say which repository the role is in, as owner/repo.",
          )
        : ((await rolesIn(s, program)) ??
          rolesUnread(
            program,
            `There's no repository ${program} you can read.`,
          ));
    const wrong = roleWrong(roles, values.role);
    if (wrong !== null) return refuse({ why: wrong, at: "role" });
  }
  // The money goes first, so whatever refuses after it says that it went, once it has said why.
  let added: number | null = null;
  const didnt = (why: string): StartOutcome =>
    refuse({
      why:
        added === null
          ? `${to.agent} didn't start: ${why}.`
          : `${to.agent} didn't start: ${why}. Its budget has the ${amountWords(added)} you gave it.`,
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
      field("choose") !== "" && (await choosePlace(s, to.agent, choice));
    if (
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
      choice.place === "githost"
        ? ON_GITHOST
        : choice.place === "codespaces"
          ? IN_CODESPACES
          : choice.runner;
    const r = await agentAct(s, to.agent, {
      kind: "start",
      runner: kept ? null : named,
      goal,
      message: values.what === "" ? null : values.what,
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
      said: startedWords(to.agent, r),
      waits:
        r.on?.kind !== "codespace" && isComputerWaits(r.waits) ? r.waits : null,
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (added === null && e.status === 409 && e.type === "changed")
      return refuse(
        {
          why: `${to.agent}'s budget changed since you opened this, so nothing was added and it didn't start. Check its budget, then start it.`,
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

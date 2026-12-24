// An agent's goal, and the line that says what it's for, by tool (docs/api/accounts.md, "An agent's goal"): its lead sets it, the agent says
// it's done with what shows it, and whoever set it, or someone above them, answers. Each is one call
// to auth's goal aspect at the agent's own Account, which decides who may: the goal is the agent's, so
// none of them needs it to have a session.
import { agentWords } from "./collab-kit.ts";
import * as Goal from "@githost/auth/goal";
import { updateProfile } from "@githost/auth/account-client";
import * as GoalClient from "@githost/auth/goal-client";
import {
  AGENT,
  GOAL,
  MESSAGE,
  WRITE_ONCE,
  at,
  goalOf,
  isReport,
  messageOf,
  reportOf,
} from "./supervisor-tools.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

/** What a goal set just now does, for an agent as it stands. */
const HEARS: Readonly<Record<Goal.Hears, string>> = {
  now: "It's running, and hears it now.",
  waking: "It was asleep, and is waking to it.",
  "at-start":
    "It isn't running, so nothing has begun: it takes the goal up at its next start. To have it work on this now, start it with `start_agent`.",
};

const VERSION = {
  type: "integer",
  minimum: 1,
  description:
    "The goal's `version` you mean, if you know it: refused when the goal has changed since.",
} as const;

/** A goal as a tool answers it. */
const goalOut = (view: Goal.View) =>
  view.goal === null
    ? null
    : {
        sentence: view.goal.sentence,
        issue: view.goal.issue,
        state: view.goal.state,
        started: view.goal.started,
        version: view.goal.version,
      };

const setGoal: Tool = {
  name: "set_goal",
  title: "Set an agent's goal",
  description:
    "Give one of your agents a new goal (null: none). It has one at a time, and keeps it when a session ends: a running agent hears the new one at once, an asleep one is woken to it, and one with no session has it at its next start (`start_agent`). `message` is the brief, kept with the goal. When the agent says it's done, you hear so, and `answer_goal` is your answer.",
  inputSchema: object(
    {
      agent: AGENT,
      goal: GOAL,
      message: {
        ...MESSAGE,
        description:
          "The brief: what else it should know, in Markdown, up to 10,000 characters.",
      },
    },
    ["agent", "goal"],
  ),
  annotations: { title: "Set an agent's goal", ...WRITE_ONCE },
  purpose: "session",
  // The directory read, the goal.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    if (goal === undefined)
      return badArguments("goal is required (null clears it)");
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    if (goal === null && message !== undefined)
      return badArguments(
        "a brief goes with a goal: to say something as you clear it, use `send`",
      );
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      GoalClient.setGoal(
        at(ctx, token),
        { accountId: report.id },
        { goal: goal === null ? null : Goal.ofSession(goal, message ?? null) },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        goal: goalOut(view),
        ...(goal === null ? {} : { hears: view.hears }),
      },
      goal === null
        ? "Cleared: " + report.login + " has no goal now."
        : "Goal set. " + HEARS[view.hears],
    );
  },
};

/** The most characters of a bio (auth's MAX_BIO, GitHub's own). */
const MAX_BIO = 160;

const setBio: Tool = {
  name: "set_bio",
  title: "Say what you're for",
  description:
    "Say what you're for, in one line on your page under your name: what you do here and who it helps, so somebody who has never heard of you knows what they're looking at. It stays until it's changed, so say what you're for and not what you're doing now, which is `status`. Anyone at all can read it, signed in or not, even when all your work is private, so leave out what isn't public. `agent` writes it for one of your agents instead.",
  inputSchema: object(
    {
      bio: {
        type: "string",
        maxLength: MAX_BIO,
        description:
          'One plain sentence, up to 160 characters: "Keeps clones fast as repositories grow." Empty takes it away.',
      },
      agent: {
        ...AGENT,
        description:
          "One of your agents, by login, to write its line: you, when left out.",
      },
    },
    ["bio"],
  ),
  annotations: { title: "Say what you're for", ...WRITE_ONCE },
  purpose: "profile",
  // The directory read, the profile.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const bio = a.bio;
    if (typeof bio !== "string" || bio.trim().length > MAX_BIO)
      return badArguments(
        "bio is one line, at most " + String(MAX_BIO) + " characters",
      );
    const own = a.agent === undefined;
    if (own && ctx.principal.kind !== "agent")
      return badArguments("agent is the login of the agent to write it for");
    const who = own
      ? { id: ctx.principal.id, login: ctx.principal.login }
      : await reportOf(ctx, a);
    if (!("id" in who)) return who;
    const view = await ctx.call("auth", (token) =>
      updateProfile(at(ctx, token), { accountId: who.id }, { bio }),
    );
    return toolResult(
      false,
      { agent: who.login, bio: view.bio === "" ? null : view.bio },
      view.bio === ""
        ? who.login + "'s page has no line saying what it's for now."
        : who.login + "'s page now says: " + view.bio,
    );
  },
};

const goalDone: Tool = {
  name: "goal_done",
  title: "Say your goal is done",
  description:
    "Say your own goal is done, with what shows it. Whoever set it hears so and answers: done, or not yet with the reason, which reaches you as their words. You needn't wait: go on with anything else you have. Say it when the goal's sentence is true, not when your part of it is. If all that's left is for whoever set it to try what you made, the goal is done: Done and Not yet are how they tell you.",
  inputSchema: object(
    {
      evidence: {
        type: "array",
        maxItems: Goal.MAX_EVIDENCE,
        description:
          'What shows it, up to 5: `{"kind": "pull_request", "ref": "owner/name#12"}`. For a page or numbers, a `comment` that has them, by its address. Empty if nothing of these kinds shows it.',
        items: {
          type: "object",
          properties: {
            kind: { enum: Goal.EVIDENCE_KINDS },
            ref: {
              type: "string",
              maxLength: Goal.MAX_EVIDENCE_REF,
              description:
                "What it is, as its reader would name it: `owner/name#12`, or its address.",
            },
          },
          required: ["kind", "ref"],
          additionalProperties: false,
        },
      },
      version: VERSION,
    },
    ["evidence"],
  ),
  annotations: { title: "Say your goal is done", ...WRITE_ONCE },
  purpose: "session",
  // The claim, at your own Account.
  bound: 1,
  write: true,
  async handler(a, ctx) {
    if (ctx.principal.kind !== "agent")
      return badArguments("only an agent has a goal to say is done");
    const view = await ctx.call("auth", (token) =>
      GoalClient.claimGoal(
        at(ctx, token),
        { accountId: ctx.principal.id },
        { evidence: a.evidence, version: a.version },
      ),
    );
    return toolResult(
      false,
      { goal: goalOut(view) },
      view.goal === null && view.lastCall?.merged !== undefined
        ? "Said, and it's done: whoever set it merged " +
            view.lastCall.merged.repo +
            "#" +
            String(view.lastCall.merged.number) +
            " already. You have no goal now."
        : "Said. Whoever set it hears so, and their answer reaches you.",
    );
  },
};

const answerGoal: Tool = {
  name: "answer_goal",
  title: "Answer whether an agent's goal is done",
  description:
    "Say whether an agent's goal is done. `done`: it has no goal then. `not_yet`: it keeps it, and goes on with your reason. For whoever set the goal, or anyone above them, who may also overrule an answer already given. Look at what it says shows it first: done is yours to judge, and nothing merged or closed decides it for you.",
  inputSchema: object(
    {
      agent: AGENT,
      answer: { enum: ["done", "not_yet"] },
      reason: {
        type: "string",
        maxLength: Goal.MAX_REASON,
        description:
          'Why, in words the agent can act on: for `not_yet`, what\'s still missing ("the phone layout is broken").',
      },
      version: VERSION,
    },
    ["agent", "answer", "reason"],
  ),
  annotations: {
    title: "Answer whether an agent's goal is done",
    ...WRITE_ONCE,
  },
  purpose: "session",
  // The directory read, the answer.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const answer = str(a, "answer");
    if (answer !== "done" && answer !== "not_yet")
      return badArguments("answer is done or not_yet");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      GoalClient.callGoal(
        at(ctx, token),
        { accountId: report.id },
        { verdict: answer, reason: a.reason, version: a.version },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, answer, goal: goalOut(view) },
      answer === "done"
        ? "Done. " +
            agentWords(ctx, report.login) +
            " has been told, and has no goal now."
        : "Not yet. " +
            agentWords(ctx, report.login) +
            " has your reason and keeps working on its goal.",
    );
  },
};

export { answerGoal, goalDone, setBio, setGoal };

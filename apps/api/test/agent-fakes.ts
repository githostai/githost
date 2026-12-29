// An agent's budget and adoption at its Account, and a message at an Inbox, as the fakes answer
// them (src/rest/sessions-ops.ts budgetRoute, principals-ops.ts postAdopt, messages-ops.ts).
import type * as Agents from "@githost/auth/agents";
import type * as Budget from "@githost/auth/budget";
import type * as Goal from "@githost/auth/goal";
import type * as Question from "@githost/auth/question";
import type * as Session from "@githost/auth/session";
import type * as StopWalk from "@githost/auth/stop-walk";
import type * as Inbox from "@githost/repo/inbox";
import type { Answer, Sent } from "./fakes.ts";

const BUDGET_STATE: Budget.View["state"] = {
  budget: 5_000_000,
  spent: 1_000_000,
  allotted: 500_000,
  unpriced: [],
  exhaustedAt: null,
};

const GOAL: Goal.View = {
  goal: {
    sentence: "Keep main green",
    body: "",
    issue: null,
    state: "working",
    stateAt: Date.UTC(2026, 11, 17),
    setBy: 101,
    setAt: Date.UTC(2026, 11, 17),
    version: 1,
    claim: null,
    started: true,
    heard: null,
  },
  lastCall: null,
  met: null,
  mayCall: true,
};

/** What an agent asks before it goes on. */
const ASKED: Question.View = {
  id: "0123456789abcdef0123",
  state: "open",
  can: ["yes", "no"],
  tool: "Bash",
  input: '{"command":"ls"}',
  digest: "ab".repeat(32),
  hidden: null,
  reason: null,
  folder: "/srv/harbor",
  helper: null,
  askedAt: Date.UTC(2026, 11, 14),
  firstAskedAt: null,
  answer: null,
  answeredBy: null,
  through: null,
  answeredAt: null,
  takenAt: null,
  result: null,
  session: "5c8d15a04e8d25ff3c7a",
  missedAt: null,
  held: true,
  message: null,
  rule: null,
  goodUntil: null,
  saidNo: null,
  ended: null,
  endedAt: null,
};

/** auth's budget and creator routes at an agent's Account. */
function agentAccount(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0];
  if (path === "/goal" || path === "/goal/claim" || path === "/goal/calls")
    return { status: path === "/goal/calls" ? 201 : 200, body: GOAL };
  if (path === "/questions")
    return {
      status: 200,
      body: { open: [ASKED], ended: [], there: true } satisfies Question.List,
    };
  if (path === "/questions/" + ASKED.id + "/answer")
    return {
      status: 200,
      body: {
        question: { ...ASKED, state: "sending", can: [], answeredBy: 7 },
        there: true,
      } satisfies Question.Answered,
    };
  if (path === "/goal/history")
    return {
      status: 200,
      body: {
        acts: [
          {
            seq: 2,
            kind: "set",
            at: Date.UTC(2026, 11, 2),
            by: 1,
            version: 1,
            goal: {
              sentence: "The carriers are moved",
              body: "Start with the pin.",
              issue: { repository: "acceptance/pin", number: 3 },
            },
          },
        ],
        next: null,
        newest: true,
      } satisfies Goal.History,
    };
  if (path === "/goal/told")
    return s.method === "POST"
      ? { status: 202, body: { telling: true } satisfies Goal.Telling }
      : { status: 200, body: { telling: false } satisfies Goal.Telling };
  if (path === "/usage/goals" && s.method === "GET")
    return {
      status: 200,
      body: {
        goals: [
          {
            goal: "acceptance/pin#3",
            microUsd: 1_250_000,
            firstAt: Date.UTC(2026, 11, 14),
            lastAt: Date.UTC(2026, 11, 15),
          },
        ],
        others: 0,
        notSaid: 500_000,
        total: 1_750_000,
      } satisfies Session.Goals,
    };
  if (path === "/usage/days" && s.method === "GET")
    return {
      status: 200,
      body: {
        days: [
          {
            day: "2026-12-14",
            microUsd: 1_500_000,
            models: [
              {
                model: "claude-opus-5-5",
                uncached: 40,
                cached: 40,
                output: 20,
              },
            ],
          },
        ],
      } satisfies Session.Days,
    };
  if (path === "/" && s.method === "PATCH")
    return { status: 200, body: s.body };
  if (path === "/budget" && s.method === "GET")
    return {
      status: 200,
      body: {
        state: BUDGET_STATE,
        pace: { perHour: 2_000_000, lastDay: 9_500_000 },
        slots: [],
        lowAt: 1_700_000_000_000,
        ledger: [
          {
            id: "fund:9",
            at: 1_700_000_000_000,
            kind: "fund",
            amount: 5_000_000,
            by: 101,
            other: null,
            session: null,
            uncached: 0,
            cached: 0,
            output: 0,
            budget: 5_000_000,
            spent: 0,
            allotted: 0,
            before: null,
          },
        ],
        next: 9,
        funded: [
          { by: 101, part: 3_000_000 },
          { by: null, part: 2_000_000 },
        ],
        spentBelow: 0,
        spendsFrom: 101,
      } satisfies Budget.View,
    };
  if (path === "/budget" && s.method === "PUT")
    return {
      status: 200,
      body:
        Reflect.get(Object(s.body), "was") === 5_000_000
          ? ({
              set: true,
              state: { ...BUDGET_STATE, budget: 3_000_000 },
              floor: false,
              back: 500_000,
              resumed: false,
            } satisfies Budget.SetAnswer)
          : ({ set: false, state: BUDGET_STATE } satisfies Budget.SetAnswer),
    };
  if (path === "/budget/fund")
    return {
      status: 200,
      body: { state: BUDGET_STATE, resumed: true } satisfies Budget.Funded,
    };
  if (path === "/stop" && s.method === "PUT")
    return {
      status: 200,
      body: {
        stopped: { at: 1_700_000_000_000, by: "mona", why: "", top: null },
        session: { id: "s-1", state: "stopping" },
      } satisfies Session.Stopped,
    };
  if (path === "/stop/tree")
    return {
      status: s.method === "GET" ? 200 : 202,
      body: {
        going: s.method === "DELETE" ? "start" : "stop",
        started:
          s.method === "DELETE" ? { by: "mona", at: 1_700_000_001_000 } : null,
        at: 1_700_000_000_000,
        by: "mona",
        why: "",
        done: false,
        counts: {
          agents: 2,
          waiting: 1,
          stopping: 1,
          stopped: 0,
          started: 0,
          working: 1,
          outside: 0,
          own: 0,
          refused: 0,
          spared: 0,
        },
        agents: [
          {
            memberId: 2 ** 40 + 1,
            seq: 1,
            waiting: false,
            after: 0,
            attempt: 0,
            failed: null,
            stands: {
              login: "mona/scout",
              state: "stopping",
              ending: { since: 1_700_000_000_000, place: "githost" },
              working: true,
              outside: false,
              own: null,
              refused: null,
            },
          },
          {
            memberId: 2 ** 40 + 999,
            seq: 2,
            waiting: true,
            after: 0,
            attempt: 1,
            failed: "It didn't answer",
            stands: null,
          },
        ],
        next: null,
      } satisfies StopWalk.View,
    };
  if (path === "/session/model")
    return { status: 200, body: { model: null, effort: "high" } };
  if (path === "/remove" && s.method === "POST")
    return { status: 200, body: { job: "job-9" } };
  if (path === "/stop" && s.method === "DELETE")
    return { status: 204, body: null };
  if (path === "/creator")
    return {
      status: 200,
      body: {
        accountId: 2 ** 40 + 77,
        creatorId: 101,
        chain: [101],
        endedTokens: [
          { name: "first", madeBy: 101, lastUsedAt: null },
          { name: "ci", madeBy: null, lastUsedAt: 1_800_000_000_000 },
        ],
      } satisfies Agents.Adopted,
    };
  return undefined;
}

/** The Inbox's POST /messages, and GET /messages/:id for whether it was read. */
function messageInbox(s: Sent): Answer | undefined {
  if (s.path === "/messages" && s.method === "POST")
    return {
      status: 201,
      body: { messageId: "m-1" } satisfies Inbox.MessageAnswer,
    };
  if (s.path === "/messages/0a1b" && s.method === "GET")
    return {
      status: 200,
      body: {
        messageId: "0a1b",
        sentAt: Date.UTC(2026, 11, 16, 6),
        readAt: null,
      } satisfies Inbox.MessageState,
    };
  return undefined;
}

export { ASKED, agentAccount, messageInbox };

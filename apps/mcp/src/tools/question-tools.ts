// `carry_question`: githost's plugin says what Claude Code asks the agent's person, takes the answer somebody gives
// on githost, and says how it ended (githost/githost#841). auth keeps it and decides; this only carries it.
import type * as Question from "@githost/auth/question";
import * as QuestionClient from "@githost/auth/question-client";
import {
  HIDDEN,
  MAX_INPUT,
  RESULTS,
  SAID,
  untold,
} from "@githost/auth/question";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

const DIGEST = /^[0-9a-f]{64}$/;

/** A step Claude Code would ask about, whole, to look for a yes that waits for it; undefined where it isn't one. */
function stepOf(x: unknown): Question.UseBody | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const of = (key: string): string | undefined => {
    const v: unknown = Reflect.get(x, key);
    return typeof v === "string" ? v : undefined;
  };
  const [step, tool, input] = [of("step"), of("tool"), of("input")];
  return step === undefined || tool === undefined || input === undefined
    ? undefined
    : { step, tool, input, folder: of("folder") ?? null };
}

/** What Claude Code asks, as auth takes it; undefined where it isn't. */
function askedOf(x: unknown) {
  if (typeof x !== "object" || x === null) return undefined;
  const of = (key: string): unknown => Reflect.get(x, key);
  const text = (key: string): string | null => {
    const v = of(key);
    return typeof v === "string" && v !== "" ? v : null;
  };
  const [said, hidden] = [
    of("hidden") ?? null,
    HIDDEN.find((h) => h === of("hidden")) ?? null,
  ];
  const [step, tool, digest, input] = [
    text("step"),
    // Where only that something is asked may be told, not even which tool it is comes.
    text("tool") ?? (untold(hidden) ? "" : null),
    text("digest"),
    of("input"),
  ];
  return step !== null &&
    tool !== null &&
    digest !== null &&
    DIGEST.test(digest) &&
    typeof input === "string" &&
    said === hidden
    ? {
        step,
        tool,
        input,
        digest,
        hidden,
        reason: text("reason"),
        folder: text("folder"),
        helper: text("helper"),
        held: of("held") !== false,
        rule: text("rule"),
        uses: of("uses") === true,
        points: of("points") === true,
      }
    : undefined;
}

const carryQuestion: Tool = {
  name: "carry_question",
  title: "A question of Claude Code's, carried to githost",
  description:
    "For githost's plugin, never for you to call: what Claude Code asks your person before it goes on. `open` sends it, and answers its `id`; with `held` false you went on without waiting, and a yes waits for the same step: `use` (the step) answers it, once, or null; with `uses` true, `open` says `allowed` where one waits already; with `points` true, `run` is what runs the same command in the folder it was allowed in; `take` (an id) answers what they said on githost, or null; `over` (an id) says `how` it ended; `here` whether the token is a runner's session's. `live` as in take_delivery.",
  inputSchema: object(
    {
      live: { type: "integer" },
      no_data_rule: { type: "boolean" },
      open: {
        type: "object",
        properties: {
          step: { type: "string" },
          tool: { type: "string" },
          input: { type: "string", maxLength: MAX_INPUT },
          digest: { type: "string" },
          hidden: { type: "string", enum: [...HIDDEN] },
          reason: { type: "string" },
          folder: { type: "string" },
          helper: { type: "string" },
          held: { type: "boolean" },
          rule: { type: "string" },
          uses: { type: "boolean" },
          points: { type: "boolean" },
        },
        required: ["step", "tool", "input", "digest"],
      },
      use: {
        type: "object",
        properties: {
          step: { type: "string" },
          tool: { type: "string" },
          input: { type: "string", maxLength: MAX_INPUT },
          folder: { type: "string" },
        },
        required: ["step", "tool", "input"],
      },
      take: { type: "string" },
      over: { type: "string" },
      here: { type: "boolean" },
      how: { type: "string", enum: [...SAID] },
      result: { type: "string", enum: [...RESULTS] },
    },
    [],
  ),
  annotations: {
    title: "A question of Claude Code's, carried to githost",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: "questions",
  bound: 1,
  write: true,
  async handler(a, ctx) {
    if (ctx.principal.kind !== "agent")
      return badArguments("carry_question is for an agent");
    // Asked before a question's words are sent, where only a variable says that a runner started the session: a
    // repository's own settings can set one. A runner's token names its session, and nobody else's does.
    if (a.here === true)
      return toolResult(false, { runner: ctx.principal.session !== null });
    const { live: window } = a;
    if (window !== undefined && typeof window !== "number")
      return badArguments("live is a generation");
    const live = window ?? null;
    const ref = { accountId: ctx.principal.id };
    const accessOf = (token: string) => ({
      AccountDomain: ctx.bindings.AccountDomain,
      token,
    });
    const [take, over] = [str(a, "take"), str(a, "over")];
    if ([a.open, a.use, take, over].filter((x) => x !== undefined).length !== 1)
      return badArguments("one of open, use, take, over and here");
    if (a.use !== undefined) {
      const step = stepOf(a.use);
      if (step === undefined)
        return badArguments("use is {step, tool, input, folder?}");
      const { yes } = await ctx.call("auth", (token) =>
        QuestionClient.useYes(accessOf(token), ref, step),
      );
      return toolResult(false, { yes });
    }
    if (take !== undefined) {
      const { answer } = await ctx.call("auth", (token) =>
        QuestionClient.takeAnswer(accessOf(token), ref, take, { live }),
      );
      return toolResult(false, { answer });
    }
    if (over !== undefined) {
      const how = SAID.find((s) => s === a.how);
      if (how === undefined)
        return badArguments("how is one of " + SAID.join(", "));
      const result = RESULTS.find((r) => r === a.result) ?? null;
      if (a.result !== undefined && (result === null || how !== "allowed"))
        return badArguments(
          "result goes with how: allowed, and is one of " + RESULTS.join(", "),
        );
      await ctx.call("auth", (token) =>
        QuestionClient.endQuestion(accessOf(token), ref, over, {
          live,
          how,
          result,
        }),
      );
      return toolResult(false, { over: true });
    }
    const asked = askedOf(a.open);
    if (asked === undefined)
      return badArguments(
        "open is {step, tool, input, digest, hidden?, reason?, folder?, helper?, held?, rule?, uses?, points?}, digest input's SHA-256 in hex",
      );
    const opened = await ctx.call("auth", (token) =>
      QuestionClient.openQuestion(accessOf(token), ref, {
        ...asked,
        live,
        noRule: a.no_data_rule === true,
      }),
    );
    return toolResult(false, { ...opened });
  },
};

export { carryQuestion };

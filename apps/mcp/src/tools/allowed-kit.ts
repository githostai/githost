// A yes to a command, handed to the agent with the whole command beside it (githost/githost#1004). The message itself
// holds only how the command begins: everybody above the agent may read its messages, and they stay, where the question
// was read by few and is over within a day. So the rest is asked of the agent's account as the message is handed over,
// and goes nowhere but into the agent's own conversation, which has the command already.
import { failureLine } from "@githost/lib/failure-line";
import * as QuestionClient from "@githost/auth/question-client";
import { yesIn, type Allowed } from "@githost/auth/question";
import { fromElsewhere } from "@githost/lib/asked-tool";
import type { Taken } from "@githost/repo/inbox";
import type { ToolContext } from "./tool.ts";

/** auth's question routes take it. */
export const ALLOWED_PURPOSE = "questions";
/** The longest command handed over, in characters: a longer one is in the agent's own call. */
const MOST = 8_000;

/**
 * What's said beside a yes to `step`; undefined where the message has said it all, or for another tool than Bash, whose
 * call the agent has.
 */
export function wholeStep(step: Allowed): string | undefined {
  if (step.tool !== "Bash") return undefined;
  const { command, ...rest } = JSON.parse(step.input) as Record<
    string,
    unknown
  >;
  if (typeof command !== "string" || command.length > MOST) return undefined;
  // What's in the block is what gets run, as it stands: two of two small models ran the command alone, from the folder
  // they had woken in, and their person was asked again.
  const run =
    step.folder === null
      ? undefined
      : fromElsewhere(step.tool, step.input, step.folder);
  const shown = run ?? command;
  // Longer than any run of backticks in it, so the command can't end its own block.
  const runs = shown.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  // What it's for can change, and the yes still fits (sameStep).
  const given = Object.entries(rest).flatMap(([name, v]) =>
    name === "description" ? [] : ["`" + name + ": " + JSON.stringify(v) + "`"],
  );
  const where =
    step.folder === null || run !== undefined
      ? ""
      : ", in the folder " + JSON.stringify(step.folder);
  return (
    (run === undefined
      ? "The whole command:\n\n"
      : "Run it with this one command, which goes to its folder first. Add nothing to it, and do anything else in a step of its own:\n\n") +
    fence +
    "\n" +
    shown +
    "\n" +
    fence +
    "\n\n" +
    (given.length === 0
      ? "The yes is for exactly this"
      : "The yes is for exactly this, with " + given.join(" and ")) +
    where +
    (step.folder === null || run !== undefined
      ? ""
      : ". You may be in another folder now: go to that one first, with a `cd` in a step by itself") +
    ". If you've done part of it since, run only what's left: where that needs a yes, your person is asked about it."
  );
}

/** A delivery with each command somebody said yes to whole beside their message: 1 call, where it holds such a yes. */
export async function withWholeSteps(
  ctx: ToolContext,
  taken: Taken | null,
): Promise<Taken | null> {
  const asked = (t: Taken["threads"][number]): string | undefined =>
    t.subject.type === "Message" ? yesIn(t.subject.id ?? "") : undefined;
  if (
    ctx.principal.kind !== "agent" ||
    taken === null ||
    taken.threads.every((t) => asked(t) === undefined)
  )
    return taken;
  try {
    const { allowed } = await ctx.call(
      "auth",
      (token) =>
        QuestionClient.listAllowed(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      ALLOWED_PURPOSE,
    );
    return {
      ...taken,
      threads: taken.threads.map((t) => {
        const step = allowed.find((a) => a.id === asked(t));
        const whole = step === undefined ? undefined : wholeStep(step);
        return whole === undefined || t.text === null
          ? t
          : { ...t, text: t.text + "\n\n" + whole };
      }),
    };
  } catch (error) {
    // The message says where else the command is.
    console.error(failureLine("allowed: its account couldn't say", error));
    return taken;
  }
}

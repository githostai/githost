// What a hook's run asked for, carried out: its notices and comments, and the agent it starts, each
// queued as a message of its own in the transaction that records how the run went. One function for
// every way a hook runs: on an event, on its schedule, and by itself from the queue
// (pushhooks-runs.ts), where `After` waits outside the object until the run ends.
import type * as Acts from "../acts/acts.ts";
import type {
  Effect,
  RegisteredHook,
  Run,
  RunCause,
} from "@githost/hooks/types";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import type { ModLine } from "./pushhooks-about.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksStart from "./pushhooks-start.ts";

/** What everything a run asks for is judged by and says of itself: as it stood when the run began. */
interface After {
  /** Whoever set it off, what they were here then, and their login. */
  readonly standing: Events.Standing;
  readonly sender: string;
  readonly cause: RunCause;
  /** It came in commits, whose author lines name anyone. */
  readonly brought: boolean;
  /** The act that landed the register.ts that ran. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
  /** What its notices link to. */
  readonly url: string;
  /** What set it off, said after the hook's name. */
  readonly credit: string;
  readonly mod: ModLine;
  /** Whose act it was, told nothing of it; null: they'd want to hear. */
  readonly quiet: string | null;
  /** The commit whose builds set it off (EFFECTS_PER_CAUSE). */
  readonly build: string | null;
}

/** Queue what `hook`'s run `run` asked for, in the caller's transaction. */
function carryOut(
  context: Repo.Context,
  run: number,
  hook: Pick<RegisteredHook, "name" | "start">,
  effects: readonly Effect[],
  a: After,
  now: number,
): void {
  for (const x of effects)
    if (x.kind === "start")
      PushHooksStart.planStart(
        context,
        {
          run,
          hook: hook.name,
          start: hook.start,
          agent: x.agent,
          goal: x.goal,
          message: x.message,
        },
        a,
        a.landing,
        now,
      );
  PushHooksEffects.askEffects(
    context.sql,
    {
      run,
      hook: hook.name,
      effects: effects.flatMap((x) => (x.kind === "start" ? [] : [x])),
      url: a.url,
      credit: a.credit,
      mod: a.mod,
      quiet: a.quiet,
      landing: a.landing,
      by: a.by,
    },
    a.build,
    now,
  );
}

/** What a run about no ref update records of itself. */
const NO_MOVE: Pick<Run, "ref" | "old" | "new"> = { ref: "", old: "", new: "" };

export type { After };
export { carryOut, NO_MOVE };

// register.ts's hooks' messages, in this Domain's actor queue: what happened, for the hooks that
// react to it (pushhooks-events.ts), the runs of those that may call out (pushhooks-runs.ts), the
// schedule hooks when they're due (pushhooks-schedule.ts), what each asked for (pushhooks-effects.ts),
// the agents they start (pushhooks-start.ts), and, once a register.ts lands, whether it could start
// those it names (pushhooks-landed.ts). Nothing here runs inside the write that set a hook off.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksEvents from "./pushhooks-events.ts";
import * as PushHooksLanded from "./pushhooks-landed.ts";
import * as PushHooksRuns from "./pushhooks-runs.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import * as PushHooksStart from "./pushhooks-start.ts";

type PushHooksMessage =
  | PushHooksEffects.EffectsMessage
  | PushHooksEvents.EventMessage
  | PushHooksLanded.LandedMessage
  | PushHooksRuns.RunsMessage
  | PushHooksRuns.LostMessage
  | PushHooksSchedule.ScheduleMessage
  | PushHooksSchedule.TickMessage
  | PushHooksStart.StartMessage;

function receivePushHooksMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: PushHooksMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "pushhooks/event":
      return PushHooksEvents.receiveEvent(access, message);
    case "pushhooks/effects":
      return PushHooksEffects.receiveEffects(access, message);
    case "pushhooks/runs":
      return PushHooksRuns.receiveRuns(access, message);
    case "pushhooks/lost":
      PushHooksRuns.receiveLost(access.context, message);
      return Promise.resolve();
    case "pushhooks/start":
      return PushHooksStart.receiveStart(access, message);
    case "pushhooks/landed":
      return PushHooksLanded.receiveLanded(access, message);
    case "pushhooks/tick":
      PushHooksSchedule.receiveTick(access, message);
      return Promise.resolve();
    case "pushhooks/schedule":
      return PushHooksSchedule.receiveSchedule(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const pushHooksPolicies: Queue.Policies<PushHooksMessage> = {
  ...PushHooksEvents.policies,
  ...PushHooksEffects.policies,
  ...PushHooksRuns.policies,
  ...PushHooksStart.policies,
  ...PushHooksLanded.policies,
  ...PushHooksSchedule.policies,
};

export type { PushHooksMessage as Message };
export { pushHooksPolicies as policies, receivePushHooksMessage as receive };

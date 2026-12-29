// The Inbox's actor queue (backend-actor): every message type,
// its receiver and its policy. slots/settle, wake/judge and timeline/send each wait as one message, brought
// forward by what's due sooner; the rest are enqueued behind their aspect's mark (inbox-marks.ts), so at
// most one per delay class waits. The alarm's declared cost is 1 + 1 + 8 + 1 (retention's prune is 0;
// timeline/send's is 1). A
// retired agent's handoff (3) has no mark: each turn queues the next, and one too many finds nothing.
// heir/untold (3) comes only of what that was refused.
import * as PutAwayOps from "./blocked/put-away-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as GoneOps from "./gone/gone-ops.ts";
import * as HandoffOps from "./heir/handoff-ops.ts";
import * as UntoldOps from "./heir/untold-ops.ts";
import type * as Ctx from "./inbox-context.ts";
import * as PushOps from "./push/push-ops.ts";
import * as RetentionOps from "./retention/retention-ops.ts";
import * as SlotsOps from "./slots/slots-ops.ts";
import * as MentionsOps from "./mentions/mentions-ops.ts";
import * as ThreadsOps from "./threads/threads-ops.ts";
import * as TimelineOps from "./timeline/timeline-ops.ts";
import * as WakeOps from "./wake/wake-ops.ts";

type InboxMessage =
  | PutAwayOps.Message
  | SlotsOps.SettleMessage
  | WakeOps.JudgeMessage
  | PushOps.DrainMessage
  | PushOps.NoticeMessage
  | RetentionOps.PruneMessage
  | GoneOps.PruneMessage
  | GoneOps.MergeMessage
  | HandoffOps.Message
  | UntoldOps.Message
  | TimelineOps.SendMessage
  | MentionsOps.SendMessage
  | ThreadsOps.ReadMessage
  | ThreadsOps.UnreadMessage
  | ThreadsOps.AnsweredMessage
  | ThreadsOps.ClosedMessage
  | ThreadsOps.StartMessage;

async function receiveInboxMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: InboxMessage,
): Promise<void> {
  switch (message.type) {
    case "blocked/put-away":
      return PutAwayOps.putAway(access, message);
    case "slots/settle":
      return SlotsOps.settle(access);
    case "wake/judge":
      return WakeOps.judge(access);
    case "push/drain":
      return PushOps.drain(access, message);
    case "push/notice":
      return PushOps.queueNotice(access, message);
    case "retention/prune":
      return RetentionOps.prune(access, message);
    case "gone/prune":
      return GoneOps.prune(access, message);
    case "gone/merge":
      return GoneOps.merge(access, message);
    case "heir/handoff":
      return HandoffOps.handoff(access, message);
    case "heir/untold":
      return UntoldOps.tellWriter(access, message);
    case "timeline/send":
      return TimelineOps.send(access);
    case "mentions/send":
      return MentionsOps.send(access, message);
    case "threads/read":
      return ThreadsOps.readRest(access, message);
    case "threads/unread":
      return ThreadsOps.unreadRest(access, message);
    case "threads/answered":
      return ThreadsOps.tellAsker(access, message);
    case "threads/closed":
      return ThreadsOps.tellClosed(access, message);
    case "threads/start":
      return ThreadsOps.askStart(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const inboxPolicies: Queue.Policies<InboxMessage> = {
  "blocked/put-away": PutAwayOps.policy,
  "slots/settle": SlotsOps.settlePolicy,
  "wake/judge": WakeOps.judgePolicy,
  "push/drain": PushOps.drainPolicy,
  "push/notice": PushOps.noticePolicy,
  "retention/prune": RetentionOps.prunePolicy,
  "gone/prune": GoneOps.prunePolicy,
  "gone/merge": GoneOps.mergePolicy,
  "heir/handoff": HandoffOps.policy,
  "heir/untold": UntoldOps.policy,
  "timeline/send": TimelineOps.sendPolicy,
  "mentions/send": MentionsOps.sendPolicy,
  "threads/read": ThreadsOps.readPolicy,
  "threads/unread": ThreadsOps.unreadPolicy,
  "threads/answered": ThreadsOps.answeredPolicy,
  "threads/closed": ThreadsOps.closedPolicy,
  "threads/start": ThreadsOps.startPolicy,
};

export type { InboxMessage as Message };
export { inboxPolicies as policies, receiveInboxMessage as receive };

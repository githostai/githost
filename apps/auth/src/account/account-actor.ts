// The Account Domain's actor queue, composed (backend-actor): every aspect's message union and
// policies, and the receiver that dispatches by type prefix to the owning aspect.
import * as Queue from "@githost/lib/queue";
import * as AgentsActor from "../agents/agents-actor.ts";
import * as AuditActor from "../audit/audit-actor.ts";
import * as BillingActor from "../billing/billing-actor.ts";
import * as BudgetActor from "../budget/budget-actor.ts";
import * as CodespaceActor from "../codespace/codespace-actor.ts";
import * as ConnectorActor from "../connector/connector-actor.ts";
import * as GoalActor from "../goal/goal-actor.ts";
import * as LeftActor from "../left/left-actor.ts";
import * as MachineActor from "../machine/machine-actor.ts";
import * as NoticeActor from "../notice/notice-actor.ts";
import * as RunnerActor from "../runner/runner-actor.ts";
import * as CredentialActor from "../credential/credential-actor.ts";
import * as DeletionActor from "../deletion/deletion-actor.ts";
import * as ProposalActor from "../proposal/proposal-actor.ts";
import * as RelayActor from "../session/relay-actor.ts";
import * as RemovalActor from "../removal/removal-actor.ts";
import * as RepoStandsActor from "../repo-stands/repo-stands-actor.ts";
import * as SessionActor from "../session/session-actor.ts";
import * as StopActor from "../stop/stop-actor.ts";
import * as StreamActor from "../stream/stream-actor.ts";
import * as QuestionActor from "../question/question-actor.ts";
import * as TimerActor from "../timer/timer-actor.ts";
import * as TranscriptActor from "../transcript/transcript-actor.ts";
import * as TreeActor from "../tree/tree-actor.ts";
import * as UsageActor from "../usage/usage-actor.ts";
import * as WaitingStartActor from "../waiting-start/waiting-start-actor.ts";
import type * as Account from "./account.ts";

type AccountMessage =
  | AgentsActor.Message
  | AuditActor.Message
  | BillingActor.Message
  | BudgetActor.Message
  | CodespaceActor.Message
  | ConnectorActor.Message
  | GoalActor.Message
  | LeftActor.Message
  | MachineActor.Message
  | NoticeActor.Message
  | RunnerActor.Message
  | CredentialActor.Message
  | DeletionActor.Message
  | ProposalActor.Message
  | RelayActor.Message
  | RemovalActor.Message
  | RepoStandsActor.Message
  | SessionActor.Message
  | StopActor.Message
  | StreamActor.Message
  | QuestionActor.Message
  | TimerActor.Message
  | TranscriptActor.Message
  | TreeActor.Message
  | UsageActor.Message
  | WaitingStartActor.Message;

const accountPolicies: Queue.Policies<AccountMessage> = {
  ...AgentsActor.policies,
  ...AuditActor.policies,
  ...BillingActor.policies,
  ...BudgetActor.policies,
  ...CodespaceActor.policies,
  ...ConnectorActor.policies,
  ...GoalActor.policies,
  ...LeftActor.policies,
  ...MachineActor.policies,
  ...NoticeActor.policies,
  ...RunnerActor.policies,
  ...CredentialActor.policies,
  ...DeletionActor.policies,
  ...ProposalActor.policies,
  ...RelayActor.policies,
  ...RemovalActor.policies,
  ...RepoStandsActor.policies,
  ...SessionActor.policies,
  ...StopActor.policies,
  ...StreamActor.policies,
  ...QuestionActor.policies,
  ...TimerActor.policies,
  ...TranscriptActor.policies,
  ...TreeActor.policies,
  ...UsageActor.policies,
  ...WaitingStartActor.policies,
};

async function receiveAccountMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AccountMessage,
): Promise<void> {
  switch (message.type) {
    case "agents/made":
    case "agents/member-left":
    case "agents/owner-demoted":
    case "agents/repath":
      return await AgentsActor.receive(access, message);
    case "audit/deliver":
      return await AuditActor.receive(access, message);
    case "billing/stripe":
    case "billing/end":
      return await BillingActor.receive(access, message);
    case "budget/close":
    case "budget/gather":
    case "budget/land":
    case "budget/low":
    case "budget/raised":
    case "budget/spend":
    case "budget/spent":
    case "budget/starts":
    case "budget/tell":
    case "budget/told":
      return await BudgetActor.receive(access, message);
    case "codespace/ask":
    case "codespace/drop":
    case "codespace/expire":
    case "codespace/keep":
    case "codespace/last":
    case "codespace/look":
    case "codespace/save-notice":
    case "codespace/tell":
      return await CodespaceActor.receive(access, message);
    case "connector/prune":
      return await ConnectorActor.receive(access, message);
    case "goal/answered":
    case "goal/issue":
    case "goal/message":
    case "goal/look":
    case "goal/over":
    case "goal/over-tell":
    case "goal/tell-again":
      return await GoalActor.receive(access, message);
    case "left/tell":
    case "left/line":
    case "left/drop":
    case "left/forget":
      return await LeftActor.receive(access, message);
    case "question/keep":
    case "question/look":
    case "question/said":
    case "question/tell":
    case "question/line":
      return await QuestionActor.receive(access, message);
    case "timer/look":
      return TimerActor.receive(access);
    case "machine/ask":
      return await MachineActor.receive(access, message);
    case "notice/page":
    case "notice/over":
      return await NoticeActor.receive(access, message);
    case "runner/removed":
    case "runner/renamed":
    case "runner/ends":
    case "runner/added-by":
    case "runner/org-gone":
    case "runner/adder-gone":
    case "runner/adder-gone-org":
      return await RunnerActor.receive(access, message);
    case "credential/made-with-end":
    case "credential/leaked-end":
    case "credential/leaked-links":
    case "credential/leaked-tell":
    case "credential/runners-end":
    case "credential/retention":
    case "credential/carry":
    case "credential/ending":
    case "credential/ending-notice":
      return await CredentialActor.receive(access, message);
    case "deletion/told":
    case "deletion/agents":
    case "deletion/remind":
    case "deletion/end":
    case "deletion/part":
      return await DeletionActor.receive(access, message);
    case "proposal/step":
      return await ProposalActor.receive(access, message);
    case "relay/ask":
      return await RelayActor.receive(access, message);
    case "removal/step":
      return await RemovalActor.receive(access, message);
    case "session/resting":
    case "session/prepare":
    case "session/unheard":
    case "session/owed":
    case "session/about":
    case "session/link":
    case "session/coming-up":
    case "session/listed":
    case "session/told":
    case "session/line":
    case "session/asleep":
    case "session/left":
    case "session/waits":
    case "session/stop-mark":
    case "session/stop":
    case "session/waited":
    case "session/move":
    case "session/still-refused":
    case "session/cut":
    case "session/rested":
    case "session/retire":
      return await SessionActor.receive(access, message);
    case "stop/step":
    case "stop/told":
    case "stop/resume":
      return await StopActor.receive(access, message);
    case "repo-stands/resume":
      return await RepoStandsActor.receive(access, message);
    case "stream/deliver":
    case "stream/start-over":
      return await StreamActor.receive(access, message);
    case "tree/step":
    case "tree/notice":
    case "tree/below":
      return await TreeActor.receive(access, message);
    case "usage/goal":
    case "usage/cause":
      return await UsageActor.receive(access, message);
    case "waiting-start/look":
    case "waiting-start/end":
    case "waiting-start/say":
    case "waiting-start/tell":
      return await WaitingStartActor.receive(access, message);
    case "transcript/retention":
    case "transcript/merge":
    case "transcript/whole":
    case "transcript/leaked":
      return await TranscriptActor.receive(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

export type { AccountMessage as Message };
export { accountPolicies as policies, receiveAccountMessage as receive };

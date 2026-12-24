// The machine aspect's message: `machine/ask`, a computer's question about its transcripts put to its
// person in their Inbox, or taken back (githost#481).
//
// The question is asked the first time one of their agents connects from a computer they haven't
// answered for (MachineOps.askMachine), and taken back when they answer it, when they remove the computer
// (MachineOps.removeMachine), or when it's dropped to make room for another (MachineSql.ensureMachine). One that
// connects again after either is asked about again: the event names when the computer was first kept. Each is queued in the transaction that
// changes the machine's row, so the call that asks or answers never waits on the Inbox and never fails
// because of it.
//
// - await InboxClient.deliver: one delivery, to the person whose object this is.
//
// Must not be lost: an ask never delivered leaves the question where the person doesn't look, and a
// withdrawal never delivered leaves an answered question asking. A delivery is idempotent by its event,
// so a retry is one notification.
import { HttpError } from "@githost/lib/http-error";
import type * as Queue from "@githost/lib/queue";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";

interface MachineAskMessage {
  readonly type: "machine/ask";
  readonly machineId: string;
  readonly name: string;
  /** Asked (the computer is first kept, unasked), or taken back (answered, removed, or dropped). */
  readonly asked: boolean;
  /** When it was asked or taken back: the event's own time. */
  readonly at: number;
  /** The agent that was used on it, whose session asks; absent where it's taken back. */
  readonly agentId?: number | undefined;
  /** They kept another computer by this name before this one, whether or not they've said it's theirs. */
  readonly another?: true | undefined;
  /** With `another`: what the person calls that one, where the name both say isn't it (githost#928). */
  readonly as?: string | undefined;
  /** Asked already: the same question by the name they've given the computer since, which rings nobody's phone. */
  readonly anew?: true | undefined;
}

type MachineMessage = MachineAskMessage;

const machinePolicies: Queue.Policies<MachineMessage> = {
  "machine/ask": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Asks a person about a computer's transcripts where they look for what's asked of them, or takes the question back once it's answered. Lost, the question goes unseen and nothing uploads from that computer, or an answered one goes on asking. One delivery, idempotent by its event; an Inbox that's gone (404, 410) is let go.",
    cost: 1,
    rows: { read: 1, written: 1 },
  },
};

/**
 * What it asks. The name is the computer's own word, so one that comes second under a name they know mustn't ask
 * whether that name is theirs: of course it is (githost#916). Usually it's Claude Code set up again on the same computer.
 */
const titleOf = ({ name, another, as }: MachineAskMessage): string =>
  another === true
    ? "Another computer says it's " +
      name +
      (as === undefined ? "" : ", as " + as + " does") +
      ". Is it yours?"
    : "Is " + name + " yours?";

/** The computer's page, where its question is answered. */
function machinePage(origin: string, machineId: string): string {
  return (
    origin + "/settings/runners/computers/" + encodeURIComponent(machineId)
  );
}

async function receiveMachineMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: MachineMessage,
): Promise<void> {
  const { entity, env } = access.context;
  const to = entity.accountId;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "deliver",
    aud: ["repo"],
    acting: { for: to },
    rid: crypto.randomUUID(),
  });
  const facet = message.asked ? "1" : "0";
  try {
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: to },
      {
        event: message.asked
          ? "machine/" + message.machineId + "/asked:" + String(message.at)
          : "machine/" + message.machineId + "/answered:" + String(message.at),
        repo: null,
        subject: {
          type: "TranscriptAsk",
          id: message.machineId,
          title: titleOf(message),
          url: machinePage(env.PUBLIC_ORIGIN, message.machineId),
        },
        reason: "transcript_ask",
        involved: null,
        // Which agent, so its person can tell whether that was them (githost#916).
        actor:
          message.agentId === undefined
            ? null
            : { accountId: message.agentId, kind: "Bot", ownerId: null },
        retiredMentionId: null,
        watch: null,
        // The Inbox keeps it as one slot, 0|TranscriptAsk|<machine> (home-feed, githost#481): asked sets
        // its facet, and taken back settles it without telling anyone.
        state: { v: message.at, now: { ask: facet }, was: {} },
        look: false,
        ...(message.asked && message.anew !== true ? {} : { quiet: true }),
        admin: false,
        reach: null,
        at: message.at,
      },
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    )
      return;
    throw error;
  }
}

export type { MachineMessage as Message, MachineAskMessage as AskMessage };
export {
  machinePage,
  machinePolicies as policies,
  receiveMachineMessage as receive,
};

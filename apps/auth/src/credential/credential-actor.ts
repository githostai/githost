// The credential aspect's queued work, on the Account's actor queue, all of it scheduled: retention of
// ended personal tokens (docs/RETENTION.md), 90 days after they end, one message at a time per
// account under the aspect's wake mark (credential-ops.ts scheduleRetention); and the warning before
// agents' tokens run out (ending-ops.ts). And the end of a person's token reaching the computers it
// added (token-runners-ops.ts), queued with the revoke.
import * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as CredentialOps from "./credential-ops.ts";
import type * as Credential from "./credential.ts";
import * as EndingOps from "./ending-ops.ts";
import * as LeakedOps from "./leaked-ops.ts";
import * as TokenRunnersOps from "./token-runners-ops.ts";

/** Delete a page of ended tokens, if the mark's generation is still this one's. */
interface CredentialRetentionMessage {
  readonly type: "credential/retention";
  readonly generation: number;
}

/** An agent looks at whether its tokens are about to end, if this is still its wake's generation. */
interface CredentialEndingMessage {
  readonly type: "credential/ending";
  readonly generation: number;
}

/** A person's one notice for the agents whose tokens end together at `endsAt`. */
interface CredentialEndingNoticeMessage {
  readonly type: "credential/ending-notice";
  readonly endsAt: number;
  readonly warning: Credential.EndingWarning;
  /** A later page of the same notice: its agents are marked told, and nobody is told again. */
  readonly quiet?: true | undefined;
}

/** A person's press to carry agents on: the next of them (ending-ops.ts carryStep). */
interface CredentialCarryMessage {
  readonly type: "credential/carry";
  /** The last agent this pass asked. */
  readonly after: number;
}

/**
 * Token `tokenId` (null: every one of this person's) ends at `endsAt`: the owners of the computers it
 * added hear of it, a page past `after` a step (githost#549).
 */
interface CredentialRunnersEndMessage {
  readonly type: "credential/runners-end";
  readonly tokenId: string | null;
  readonly endsAt: number;
  readonly after: {
    readonly tokenId: string;
    readonly runnerId: string;
  } | null;
  /** An owner this pass asked didn't answer, so it starts over once it's through. */
  readonly missed: boolean;
}

/**
 * A page more of what token `tokenId`, revoked at `at` by the press `act`, made ends: those it made,
 * all the way down, past the page its revoke ended (credential-ops.ts revokeToken).
 */
interface CredentialMadeWithEndMessage {
  readonly type: "credential/made-with-end";
  readonly tokenId: string;
  readonly at: number;
  readonly act: string;
}

/** A page more of what `id`, a leaked token, connection or web session, led to by way of a browser (leaked-ops.ts). */
interface CredentialLeakedEndMessage {
  readonly type: "credential/leaked-end";
  readonly id: string;
}

/** The accounts past `after` that sign-in links made from `id`, which leaked, were for are to be told, a page a step. */
interface CredentialLeakedLinksMessage {
  readonly type: "credential/leaked-links";
  readonly id: string;
  readonly after: string;
}

/** `accountId` is told that `id`, which a sign-in link for it was made from, leaked. */
interface CredentialLeakedTellMessage {
  readonly type: "credential/leaked-tell";
  readonly id: string;
  readonly accountId: number;
  /** How many tries have been answered that there's no such account; absent before the first. */
  readonly missing?: number | undefined;
}

type CredentialMessage =
  | CredentialLeakedEndMessage
  | CredentialLeakedLinksMessage
  | CredentialLeakedTellMessage
  | CredentialMadeWithEndMessage
  | CredentialRunnersEndMessage
  | CredentialCarryMessage
  | CredentialRetentionMessage
  | CredentialEndingMessage
  | CredentialEndingNoticeMessage;

const credentialPolicies: Queue.Policies<CredentialMessage> = {
  "credential/made-with-end": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with a token's revoke when what it made filled the revoke's own page: nothing else ends the rest, so a lost message would leave a token working that its maker's revoke should have ended. Its own writes only, and it queues its successor while a page comes back full.",
    cost: 0,
    // A page of MADE_WITH_PAGE (20) tokens revoked, each with its audit entry and the sessions it
    // opened, and one of as many connected apps, as the revoke's own page (DELETE /tokens/:tokenId), and the walk to them by
    // TokenMadeWithId through the ones this revoke already ended.
    rows: { read: 900, written: 500 },
  },
  "credential/leaked-end": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with a leaked credential's end when what it led to filled the first page: nothing else ends the rest. Its own writes only, and it queues its successor while a page comes back full.",
    cost: 0,
    // As credential/made-with-end's page: 20 tokens and 20 connected apps, found by MadeFrom.
    rows: { read: 900, written: 500 },
  },
  "credential/leaked-links": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with a leaked credential's end when sign-in links were made from it: nothing else tells the people they were for. Its own writes only, and it queues its successor while a page comes back full.",
    cost: 0,
    // A page of LEAK_PAGE (20) read, and a message queued for each and for the next page.
    rows: { read: 120, written: 90 },
  },
  "credential/leaked-tell": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with a leaked credential's end for each account it made a sign-in link for: only this tells that account, so a lost message would leave whoever came in by the link there. The receiver never throws, and queues itself again when the account doesn't answer, or isn't found, for LeakedOps.MISSING_TRIES.",
    cost: 1,
    rows: { read: 20, written: 10 },
  },
  "credential/runners-end": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with a token's revoke, or the account's end: a computer the token added in an organization is in another object, and only this tells it, so a lost message would leave the computer taking work after its token ended. The receiver never throws, and queues its own successor while there's more, or a new pass later when an owner didn't answer.",
    cost: TokenRunnersOps.RUNNERS_END_PAGE,
    // A page of 5 rows read and deleted, and the next page queued; a person's own computer revoked here,
    // with its audit entry and queued close (RunnerOps.applyEnd), as many as the page: 20 R, 17 W for one
    // (token-computers.test.ts), so 100 and 85 for a page, and a fifth more.
    rows: { read: 120, written: 105 },
  },
  "credential/retention": {
    kind: "may-be-dropped",
    why: "Scheduled for when ended tokens fall due. It clears its mark first, so a dropped message's work is redone by the next revocation or expiring token, which sets the mark again.",
    cost: 0,
    // A full page of RETENTION_PAGE (2,000) ended tokens deleted, measured at 12,008 read and 2,004
    // written (token-rows.test.ts): about 6 read a token, for the ended index, the indexes a delete
    // touches and what it made (token_line_kept), and 1 written. Every one is a token that's gone, and
    // the page is fixed.
    rows: { read: 14_400, written: 2_400 },
  },
  "credential/carry": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued with the press that marked the agents (EndingAgent's until), which nothing else carries on. The receiver never throws, and queues its own successor while any is marked.",
    cost: EndingOps.CARRY_COST,
    // A page of CARRY_PAGE (8): measured at 18 read and 10 written where each refused
    // (token-rows.test.ts), a row marked each and the next page queued. One carried on deletes its row
    // with its two index entries instead, so a page of those writes about 3 each.
    rows: { read: 40, written: 32 },
  },
  "credential/ending": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Nothing else tells a person that an agent's tokens are about to run out. TokenEndingWake keeps its time and generation; the receiver never throws, and queues its own successor until the tokens end.",
    cost: EndingOps.WAKE_COST,
    // Measured at 13 read and 4 written with one live token beside 60 ended (token-rows.test.ts). When
    // its tokens were last used reads one row more for each live token past the first, so an agent
    // near the tokens cap (500, or as raised, 5,000) would go over: a few is what agents hold.
    rows: { read: 40, written: 8 },
  },
  "credential/ending-notice": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued with the first of a group's EndingAgent rows, which the later ones count on: without it, none of the group is told of. Local writes only; its delivery is notice/page's. TELL_PAGE (200) agents a message, and it queues the next while a page comes back full.",
    cost: 0,
    // A full page, measured at 1,208 read and 407 written (token-rows.test.ts): about 6 read and 2
    // written for each agent marked told, by the ending index, then the notice and the next page queued.
    rows: { read: 1_450, written: 490 },
  },
};

async function receiveCredentialMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: CredentialMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  switch (message.type) {
    case "credential/made-with-end":
      CredentialOps.madeWithEndStep(context, message, now);
      return;
    case "credential/leaked-end":
      LeakedOps.leakedEndStep(context, message, now);
      return;
    case "credential/leaked-links":
      LeakedOps.leakedLinksStep(context, message);
      return;
    case "credential/leaked-tell":
      await LeakedOps.leakedTellStep(context, message);
      return;
    case "credential/runners-end":
      await TokenRunnersOps.runnersEndStep(context, message, now);
      return;
    case "credential/retention":
      CredentialOps.retain(context, message.generation, now);
      return;
    case "credential/carry":
      await EndingOps.carryStep(context, message.after);
      return;
    case "credential/ending":
      await EndingOps.wake(context, message.generation, now);
      return;
    case "credential/ending-notice":
      EndingOps.tell(
        context,
        message.endsAt,
        message.warning,
        now,
        message.quiet === true,
      );
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

export type {
  CredentialLeakedEndMessage as LeakedEndMessage,
  CredentialLeakedLinksMessage as LeakedLinksMessage,
  CredentialLeakedTellMessage as LeakedTellMessage,
  CredentialMadeWithEndMessage as MadeWithEndMessage,
  CredentialMessage as Message,
  CredentialRetentionMessage as RetentionMessage,
  CredentialRunnersEndMessage as RunnersEndMessage,
};
export { credentialPolicies as policies, receiveCredentialMessage as receive };

// The forks aspect's queued work (forks-ops.ts): `forks/copy-refs`, the fork's copy of its parent's
// refs past the snapshot's first page, one page a step; `forks/sync-outgoing`, a push here told to
// the bases its branch heads pulls in; `forks/follow`, in a base, that push followed by the pulls
// whose authors still read the head; `forks/copy-head`, such a pull's head stored in its base;
// `forks/head-gone`, this repository's deletion told to them; `forks/tell-forks`, told to its forks, which
// go with it when they're private; and `forks/with-parent`, in a fork, what that asks of it.
import * as Queue from "@githost/lib/queue";
import { MAX_NAMED } from "../lfs/lfs-routes.ts";
import { MAX_TRACKING } from "../pulls/pulls.ts";
import { MAX_LENT_PACKS, MAX_REFS_PAGE } from "./forks.ts";
import type * as Repo from "../repo/repo.ts";
import * as ForksAdopt from "./forks-adopt.ts";
import * as ForksCopy from "./forks-copy.ts";
import * as ForksOps from "./forks-ops.ts";
import * as ForksWithParent from "./forks-with-parent.ts";

type ForksMessage =
  | ForksOps.CopyRefsMessage
  | ForksOps.SyncOutgoingMessage
  | ForksOps.FollowMessage
  | ForksAdopt.AdoptMessage
  | ForksCopy.CopyHeadMessage
  | ForksOps.HeadGoneMessage
  | ForksOps.TellForksMessage
  | ForksWithParent.WithParentMessage;

async function receiveForksMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ForksMessage,
): Promise<void> {
  switch (message.type) {
    case "forks/copy-refs":
      return ForksOps.copyRefsStep(access.context, message, Date.now());
    case "forks/sync-outgoing":
      return ForksOps.syncOutgoingStep(access.context, message);
    case "forks/head-gone":
      return ForksOps.headGoneStep(access.context, message);
    case "forks/tell-forks":
      return ForksOps.tellForksStep(access.context, message, Date.now());
    case "forks/with-parent":
      return ForksWithParent.step(access.context, message, Date.now());
    case "forks/adopt":
      return ForksAdopt.adoptStep(access.context, message, Date.now());
    case "forks/copy-head":
      return ForksCopy.copyHeadStep(access.context, message);
    case "forks/follow":
      return ForksOps.followStep(access.context, message, Date.now());
    default:
      return Queue.unknownMessage(message);
  }
}

const forksPolicies: Queue.Policies<ForksMessage> = {
  "forks/copy-refs": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A fork whose copy stops has only some of its parent's branches and tags, and nothing would finish it. One page from the parent, and the ledger's borrow when the page met a newer pack.",
    cost: 2,
    // Its items are the page's refs and packs: a ref is written with its log; a pack new here is
    // listed, against the fork's list read once for the page. 11,506 read and 9,502 written for a
    // page of 1,000 refs and 1,000 packs (500 new), measured.
    rows: {
      read: 40,
      written: 10,
      each: { read: 8, written: 8, most: MAX_REFS_PAGE + MAX_LENT_PACKS },
    },
  },
  "forks/sync-outgoing": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A fork's push to a branch that heads pulls elsewhere: lost, those pulls keep the old head (their diff, checks and mergeability) until the branch moves again. One call to each of ≤ 3 bases; the rest go to the next step.",
    cost: 3,
    // Three bases a step, whatever their number: 9 read and 5 written, measured.
    rows: { read: 20, written: 8 },
  },
  "forks/adopt": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A deleted fork's pulls here: lost, they lose their heads at its purge, and the ledger holds its packs for this repository for good. The first step is the ledger's borrow; then one pull a step: the payer's reserve, the engine's adopt; the last, the ledger's release, its borrow of any needed again, and the engine's delete.",
    cost: 3,
    // One pull a step. It grows with what this repository lists, which storing a head reads about
    // seven times (3,736 read with 500 packs listed, 269 with 5); the next pull is one row of
    // pulls_gone_head, however many the fork had here. Writes stay at a stored head's: 16, measured.
    // `each`: a file in Git LFS its commits name, which isn't here.
    rows: {
      read: 7800,
      written: 28,
      each: { read: 6, written: 4, most: MAX_NAMED },
    },
  },
  "forks/copy-head": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A fork pull's head, stored in its base: lost, the pull is gone once its author loses the fork, and its row's due time would keep the next copy from being queued. Queued so a fork's push never waits on it. The fork's loan, the payer's reserve, the engine's adopt; a failure schedules its own retry.",
    cost: 3,
    // One head. It grows with what this repository lists, which storing it reads about seven times:
    // 3,532 read with 500 packs listed, 65 with 5; 17 written, measured.
    // `each`: a file in Git LFS its commits name, which isn't here.
    rows: {
      read: 7500,
      written: 28,
      each: { read: 6, written: 4, most: MAX_NAMED },
    },
  },
  "forks/follow": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A head repository's push that pulls here follow: lost, they keep the old head (their diff, checks and mergeability) until the branch moves again. The head's answer of which authors still read it, ≤ 2 calls (MAX_TRACKING authors, 64 a call), and the Tenant's of whom a required review counts the pusher as, 1.",
    cost: 3,
    // Its items are the pulls that follow: each a head move (revision, compute, queue). 9,603 read
    // and 2,706 written for 100, 99 and 33 for one, measured; 134 and 36 for one with a review comment
    // the push outdates and earlier pushes (tests/api/forks.ts), and room beside that. And each of up
    // to 50 comments whose suggestions the push applied.
    rows: {
      read: 70 + 50 * 4,
      written: 18 + 50,
      each: { read: 100, written: 28, most: MAX_TRACKING },
    },
  },
  "forks/head-gone": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A deleted or restored repository's pulls into other repositories: lost, those pulls go on asking a deleted one for their head's objects, and lose them at its purge, or show a restored one as deleted. One base a step: its call; a base with more pulls to mark is asked again.",
    cost: 1,
    // One base a step, and nothing written but the next. It reads the packs it lends (the whole list,
    // lending none past MAX_LENT_PACKS) and finds the next base among its branches' bases, about four
    // rows each: 902 read with 500 packs and 100 bases, measured.
    rows: { read: 1500, written: 4 },
  },
  "forks/tell-forks": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "A private repository deleted, restored or purged, told to its forks: lost, a private fork is left readable after its parent is gone, or stays deleted when its parent is back. Four forks a step, one call each; the rest go to the next step.",
    cost: 4,
    rows: { read: 30, written: 15 },
  },
  "forks/with-parent": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "What a private fork's parent told it: lost, the fork stays deleted though its parent is back, or keeps its storage for good, and its people never hear why it went. The logins and its administrators, then its payer's slot when it comes back.",
    cost: 3,
    // Its items are the people who hear it, each an outbox row and its destination's.
    rows: {
      read: 120,
      written: 60,
      each: { read: 10, written: 10, most: ForksWithParent.MAX_HEARERS },
    },
  },
};

export type { ForksMessage as Message };
export { forksPolicies as policies, receiveForksMessage as receive };

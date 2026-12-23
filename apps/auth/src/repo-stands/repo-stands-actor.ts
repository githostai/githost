// The repo-stands aspect's queued work: a session its repository's deletion ended goes on once that's restored.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as RepoStandsOps from "./repo-stands-ops.ts";

type RepoStandsMessage = RepoStandsOps.ResumeMessage;

const repoStandsPolicies: Queue.Policies<RepoStandsMessage> = {
  "repo-stands/resume": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "An agent that stopped with its repository would stay stopped after a restore, with nobody told. Queued because its old session may still be ending, and a start makes several calls. The receiver never throws: a failure queues its own successor with backoff, and after the last its maker is told.",
    // A start on someone's behalf, as stop/resume makes, and its maker told of a refusal.
    cost: 16,
    rows: { read: 120, written: 40 },
  },
};

async function receiveRepoStandsMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RepoStandsMessage,
): Promise<void> {
  await RepoStandsOps.resume(access.context, message);
}

export type { RepoStandsMessage as Message };
export { repoStandsPolicies as policies, receiveRepoStandsMessage as receive };

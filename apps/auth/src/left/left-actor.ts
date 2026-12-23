// The left aspect's queued work, at a retired agent's object (left-ops.ts).
import type * as Queue from "@githost/lib/queue";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import * as LeftOps from "./left-ops.ts";
import * as LeftSql from "./left-sql.ts";

/** Find who can open one, tell its owners where nobody of the agent's can, and begin its 30 days. */
interface LeftTellMessage {
  readonly type: "left/tell";
  readonly folder: string;
}

/** The agent's people get their line in Notifications, or the one they had is over. */
interface LeftLineMessage {
  readonly type: "left/line";
}

/** One's time is up. */
interface LeftDropMessage {
  readonly type: "left/drop";
  readonly folder: string;
}

/** Its machine kept a folder nothing ever ran in: nobody's work, so it goes and nobody's told. */
interface LeftForgetMessage {
  readonly type: "left/forget";
  readonly runner: string;
}

type LeftMessage =
  | LeftTellMessage
  | LeftLineMessage
  | LeftDropMessage
  | LeftForgetMessage;

// 5 s doubling to an hour, about six and a half hours in all.
const PATIENT = { attempts: 16, baseMs: 5_000, capMs: 3600_000 } as const;

const leftPolicies: Queue.Policies<LeftMessage> = {
  "left/tell": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Work nobody was told of is never deleted, and never found either. Queued a row at a time, since who may read each repository is asked of its own object. Asked again, it finds the row told and does nothing.",
    // The directory and the organization's Tenant, two people's objects, then the directory again and an owner's.
    cost: 6,
    retry: PATIENT,
    rows: { read: 140, written: 6 },
  },
  "left/line": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The agent's people hear in their notifications of work that isn't saved only through this. Queued once every row is settled, so it's one line for them all. Each delivery is idempotent by its event.",
    // The directory, the organization's Tenant, and an Inbox each.
    cost: 4,
    retry: PATIENT,
    rows: { read: 70, written: 2 },
  },
  "left/drop": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Nothing else deletes work whose 30 days are over, or the agent's saved folder after it. Asked again, it deletes what's still there.",
    cost: 2,
    retry: PATIENT,
    rows: { read: 170, written: 5 },
  },
  "left/forget": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Nothing else deletes the saved folder of an agent that never ran, whose machine didn't say it was done. Asked again, it's the same.",
    cost: 1,
    retry: PATIENT,
    rows: { read: 5, written: 2 },
  },
};

/**
 * One line for all that isn't saved, the same one each time: told again, or over once it's all gone. It's githost's
 * word, with no `actor`: a retired agent's own lines are kept off its people's lists, since nobody can answer them.
 */
async function line(context: Account.Context): Promise<void> {
  const access = { context, rid: crypto.randomUUID() };
  const agent = LeftOps.requireAgent(context);
  const rows = LeftSql.selectAll(context.sql);
  const { all } = await LeftOps.peopleOf(access, agent, null);
  const now = Date.now();
  // The same for a delivery tried again; another once a row is told, since its 30 days begin then.
  const told = Math.max(
    context.entity.retiredAt ?? 0,
    ...rows.map((l) => l.goesAt ?? 0),
  );
  const about = "unsaved:" + String(agent.accountId);
  for (const to of all) {
    const said = LeftOps.lineFor(agent.login, rows, to);
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: to },
      {
        event:
          said === undefined
            ? about + ":over:" + String(now)
            : about + ":" + String(told),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: about,
          title: said ?? agent.login + "'s unsaved work is gone",
          url: "/agents/" + agent.login,
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        settled: said === undefined,
        admin: false,
        at: now,
      },
    );
  }
}

async function receiveLeftMessage(
  { context }: Queue.ReceiveAccess<Account.Context>,
  message: LeftMessage,
): Promise<void> {
  const access = { context, rid: crypto.randomUUID() };
  switch (message.type) {
    case "left/tell":
      return await LeftOps.tell(access, message.folder);
    case "left/line":
      return await line(context);
    case "left/drop":
      return await LeftOps.drop(access, message.folder);
    case "left/forget":
      return await LeftOps.forget(access, message.runner);
  }
}

export type { LeftMessage as Message };
export { leftPolicies as policies, receiveLeftMessage as receive };

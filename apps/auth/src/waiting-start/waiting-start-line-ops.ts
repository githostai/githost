// The one line an organization's owners have about its agents that can't start until they have a way to use Claude
// (githost#870). Only an owner can give them one, and whoever wrote to the agent may be somebody else, so without the
// line the owners hear of it only if that person tells them.
//
// It rings once, as the first agent starts waiting. Each one after changes its words, and it settles once nothing
// waits, which is when the last one started or was called off, and not when a key is saved: the key may be for others.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
import type * as WaitingStart from "./waiting-start.ts";
import type * as WaitingStartQueue from "./waiting-start-queue.ts";
import * as WaitingStartSql from "./waiting-start-sql.ts";

/** " on kelp/site#7", for an issue of the organization's own: its owners may not read another's. */
function issueOf(
  org: string,
  on: { readonly repo: string; readonly number: number } | null,
): string | undefined {
  return on !== null &&
    on.repo.toLowerCase().startsWith(org.toLowerCase() + "/")
    ? on.repo + "#" + String(on.number)
    : undefined;
}

/** Who asked `agent` to start, and for which issue; never what they wrote, which an owner may not read. */
function askedWords(
  org: string,
  agent: string,
  start: WaitingStart.Start,
): string {
  const who = start.by.login;
  switch (start.kind) {
    case "message-start":
      return who + " wrote to " + agent + ".";
    case "assign-start": {
      const issue = issueOf(org, {
        repo: start.repo.name,
        number: start.issue,
      });
      return who + " assigned " + agent + " " + (issue ?? "an issue") + ".";
    }
    case "asked-start": {
      const issue = issueOf(org, start.on);
      return (
        who +
        " asked " +
        agent +
        " to start" +
        (issue === undefined ? "" : " on " + issue) +
        "."
      );
    }
  }
}

/**
 * What the line says while something waits, and its page: the start form of the one that has waited longest, which has
 * each way an owner can set up. `ways` has Notifications say so on a button (web's lib/inbox/subject.ts askOf).
 * Undefined when nothing waits.
 */
function standing(
  context: Account.Context,
): Pick<WaitingStart.Line, "title" | "url"> | undefined {
  const { entity, sql } = context;
  const { total, rows } = WaitingStartSql.list(sql, 1);
  const first = rows[0];
  if (first === undefined) return undefined;
  const agent = entity.login + "/" + first.name;
  return {
    title:
      (total === 1
        ? agent + " can't start until it has a way to use Claude. "
        : agent +
          " and " +
          String(total - 1) +
          " more of " +
          entity.login +
          "'s agents can't start until they have a way to use Claude. ") +
      askedWords(entity.login, agent, first.start),
    url: "/agents/" + agent + "?tab=sessions&start=1&ways=1",
  };
}

/** Say what's so now, if it isn't what was said last. No call. */
function say(context: Account.Context, now: number): void {
  const { entity, sql, storage } = context;
  storage.transactionSync(() => {
    const last = WaitingStartSql.selectLine(sql);
    const stands = last !== undefined && !last.over;
    const next = standing(context);
    if (
      next === undefined
        ? !stands
        : stands && last.title === next.title && last.url === next.url
    )
      return;
    const at = Math.max(now, (last?.at ?? 0) + 1);
    WaitingStartSql.putLine(sql, {
      ...(next ?? {
        title:
          "None of " +
          entity.login +
          "'s agents is waiting for a way to use Claude now.",
        // Its page alone: there's nothing left to set up.
        url: last?.url.split("?")[0] ?? "/" + entity.login,
      }),
      at,
      over: next === undefined,
      heardAt: stands ? last.heardAt : undefined,
    });
    QueueSql.enqueue<WaitingStartQueue.Tell>(
      sql,
      { type: "waiting-start/tell", at, after: 0 },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

/**
 * The line as said at `at`, to a page of the owners: the page (1), and a delivery to each. Dropped once something newer
 * was said, which goes to them all. It rings until every owner has heard that an agent waits. Throws when a call fails,
 * and the queue tries the page again: an Inbox ignores a saying it has.
 */
async function tell(
  context: Account.Context,
  { at, after }: WaitingStartQueue.Tell,
  now: number,
): Promise<void> {
  const { entity, env, sql, storage } = context;
  const line = WaitingStartSql.selectLine(sql);
  if (line === undefined || line.at !== at) return;
  const { recipients, next } = await NoticeOps.peoplePage(context, after);
  const id = "waiting-starts:" + String(entity.accountId);
  for (const recipient of recipients)
    await InboxClient.deliver(
      {
        InboxDomain: env.InboxDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "deliver",
          aud: ["repo"],
          acting: { for: recipient },
          rid: crypto.randomUUID(),
        }),
      },
      { accountId: recipient },
      {
        event: id + ":" + String(at),
        repo: null,
        subject: {
          type: "AccountNotice",
          id,
          title: line.title,
          url: line.url,
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        ...(line.over ? { settled: true } : {}),
        ...(!line.over && line.heardAt !== undefined ? { quiet: true } : {}),
        at,
      },
    );
  if (next !== null) {
    QueueSql.enqueue<WaitingStartQueue.Tell>(
      sql,
      { type: "waiting-start/tell", at, after: next },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    return;
  }
  storage.transactionSync(() => {
    const held = WaitingStartSql.selectLine(sql);
    // Said anew while this went out: they've heard that an agent waits all the same.
    if (
      held !== undefined &&
      !held.over &&
      !line.over &&
      held.heardAt === undefined
    )
      WaitingStartSql.putLine(sql, { ...held, heardAt: now });
  });
}

/** GET /waiting-starts/told: whether the organization's owners have heard, for an agent of its that waits. */
function told(context: Account.Context): WaitingStart.Told {
  const line = WaitingStartSql.selectLine(context.sql);
  return {
    told: line !== undefined && !line.over && line.heardAt !== undefined,
  };
}

export { say, tell, told };

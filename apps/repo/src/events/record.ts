// The one way a write records an event: into the repository's own log (repo_events, webhooks' and
// the API's source, and the one outbox the fan-out reads for the payer's Tenant and each
// recipient's Inbox: replication-ops.ts). Call it inside the transaction of the write it records,
// after the write: everything it does is local and synchronous, and delivery is queued. What it
// costs the writer doesn't grow with who hears it: the log row and, at most, one fan-out message.
import { isAgentId } from "@githost/directory/read";
import * as Acted from "../acted/acted.ts";
import * as ActedSql from "../acted/acted-sql.ts";
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as CiDispatchOps from "../ci/ci-dispatch-ops.ts";
import * as InboxJson from "../inbox/inbox-json.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as CiDefaultOps from "../ci/ci-default-ops.ts";
import * as ProjectItemsOps from "../project-items/project-items-ops.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import * as EventsSql from "./events-sql.ts";
import type * as Events from "./events.ts";

/**
 * `event` as its recipients hear it: an act by someone below write here wakes no one, so each of them
 * is only sent it (`reach` "*": "send"), whatever its reason, a mention, an assignment or a review
 * request among them. It waits for the agent's next turn (docs/contributing/access.md, "A mention
 * wakes only from a writer"). So does an act a stranger's set off: a workflow job's token holds write,
 * but its run is whoever's act started it, a stranger's comment that runs a workflow among them. A
 * mod's act wakes only whom its event names, which `$.comment` does, within its hook's hour
 * (pushhooks-effects.ts): what a mod does by calling the API names no one, so it wakes no one. Local reads only:
 * the act and its causes, at most MAX_CAUSES. An agent that asked its author, and can't go on until they
 * answer, hears it now whoever they are: it chose whom to wait for (githost#746).
 */
function heardAs(
  context: ReplicationOps.Recording,
  event: Events.Def,
  by: Events.By,
): Events.Def {
  // No actor, or no act to judge (githost's own doing, recorded as nobody's): as it always was.
  if (event.actor === null || by.act === Acts.NOBODY) return event;
  const act = ActsSql.select(context.sql, by.act);
  if (act.hook !== null && "reach" in event.payload) return event;
  const stranger = [act, ...ActsSql.selectCauses(context.sql, act)].some(
    (a) => a.hook === null && Acts.standingOf(a) === "stranger",
  );
  if (!stranger && act.hook === null) return event;
  const { answers } = event.payload;
  return {
    ...event,
    payload: {
      ...event.payload,
      reach: IssuesReach.waitingReach(
        IssuesReach.judgeReach(
          [],
          false,
          InboxJson.isIdList(answers) ? answers : [],
        ),
      ),
    },
  };
}

/** Record `event`, done by `by`'s act: its seq in the repository's log. */
function recordEvent(
  context: ReplicationOps.Telling,
  done: Events.Def,
  now: number,
  by: Events.By,
): number {
  const event = heardAs(context, done, by);
  // The repository's row as the change left it (a rename, a transfer): the payer its stream goes to.
  const repo = RepoSql.select(context.sql);
  // A transfer's old payer, before the log names the new one.
  const before =
    event.type === "repo.transferred"
      ? EventsSql.lastPayer(context.sql)
      : undefined;
  // What it means to the payer's Tenant and to each recipient, as things stand in this transaction:
  // kept on its own row for the fan-out, so who hears it costs no row.
  const seq = EventsSql.nextSeq(context.sql);
  const sends =
    repo === undefined
      ? []
      : ReplicationOps.sendsOf(
          context,
          repo,
          { ...event, seq, at: now },
          before,
          by.facts === true,
        );
  EventsSql.append(
    context.sql,
    event,
    now,
    repo === undefined
      ? undefined
      : { tenantId: repo.tenantId, epoch: repo.epoch },
    seq,
    sends,
  );
  // An agent that did this itself was at work here (githost#907).
  const actorId = event.actor?.accountId;
  if (
    actorId !== undefined &&
    isAgentId(actorId) &&
    by.act !== Acts.NOBODY &&
    Acted.atWork(ActsSql.select(context.sql, by.act), actorId)
  )
    ActedSql.note(context.sql, actorId, now);
  // The agents a comment mentions, each not heard yet until its Inbox says it was (program#379).
  if (
    event.type === "issues.comment_created" &&
    event.subject.kind === "issue-comment" &&
    event.mentions !== undefined
  )
    IssuesSql.insertMentioned(
      context.sql,
      event.subject,
      event.mentions.filter(isAgentId),
      seq,
    );
  // The agents a review wakes or mentions, alike (githost#1028): the pull request's author where it `answers`
  // them, who hears of no other review by itself.
  if (event.type === "pulls.review_submitted") {
    const answers: readonly unknown[] = Array.isArray(event.payload.answers)
      ? event.payload.answers
      : [];
    IssuesSql.insertMentioned(
      context.sql,
      { kind: "review-given", id: event.subject.id },
      [...answers, ...(event.mentions ?? [])].filter(
        (id): id is number => typeof id === "number" && isAgentId(id),
      ),
      seq,
    );
  }
  // An agent handed an issue, a pull request or a review of one hasn't read that yet either (githost#756),
  // unless it took it itself.
  const review = event.type === "pulls.review_requested";
  if (
    review ||
    event.type === "issues.assigned" ||
    event.type === "pulls.assigned"
  ) {
    const { assignee, reviewer } = event.payload;
    const to = review ? reviewer : assignee;
    if (
      typeof to === "number" &&
      isAgentId(to) &&
      to !== event.actor?.accountId
    )
      IssuesSql.upsertHanded(
        context.sql,
        review ? "review" : "assigned",
        event.subject.id,
        to,
        seq,
      );
  }
  if (repo === undefined) return seq;
  // The Tenant's copy and each recipient's notification: the fan-out reads them from the log.
  ReplicationOps.recorded(context);
  RetentionOps.written(context, now);
  // A wiki's log is its own, and sets off nothing: no workflow runs in a wiki (as on GitHub), and it
  // has no issues, hooks or webhooks of its own. What its edits tell is its parent's (wiki/wiki.ts).
  if (repo.wikiOf !== null) return seq;
  // Projects holding the issue as an item: each told it changed (project-items/facts), queued.
  ProjectItemsOps.recorded(context.sql, repo.repoId, event, now);
  // Saved work (a stopped agent's ended/ branch) is kept and shown, and sets off nothing: no
  // workflow, mod, webhook or notification. A stopped agent's last push must not run code with the
  // repository's secrets or reach anyone's endpoint. The one place for it, before the fan-out.
  if (ReplicationOps.savedWork(event)) return seq;
  // CI triggers on the event as recorded: a push to a branch or tag becomes a pending dispatch.
  CiDispatchOps.record(context, repo, { ...event, seq }, by, now);
  // And what the default branch's workflows listen for besides: schedules, issues and comments.
  CiDefaultOps.recorded(context, repo, { ...event, seq }, now, by);
  // Webhooks: a fan-out queued when an active hook subscribes to what it is on GitHub.
  WebhooksOps.recorded(context, seq, event, now);
  // The mods: a reaction queued for each of GitHub's events it is, in each mod that reacts to it.
  PushHooksOps.recorded(context, seq, event, by, now);
  // Watches that answer once: whoever waits on what this finished is told (watches/done).
  WatchesOnceArm.eventRecorded(
    context.sql,
    event,
    WebhooksEvents.githubEvents(event),
  );
  return seq;
}

const savedWork = ReplicationOps.savedWork;

export { recordEvent as event, savedWork };

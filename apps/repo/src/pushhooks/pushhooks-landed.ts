// Told to whoever put a register.ts in place: which of the agents it names a hook couldn't start now
// (docs/contributing/mods.md, "Starting and waking agents"). A push and commit_files say it in their own
// answers. Every other way a register.ts lands (a merge, the merge queue, the default branch switched,
// the refs and contents APIs, the web's editor) comes through PushHooksOps.register, which queues this,
// so a new one is told with nothing to add.
//
// It's a notice to them alone, never the pull request's timeline: whether an agent is stopped or out of
// budget is for whoever could start it by hand (pushhooks-startable.ts), not for everyone who reads the
// repository. It wakes no agent. Nothing is said when every start could go ahead.
import type * as Inbox from "../inbox/inbox.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Acts from "../acts/acts.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { noticeOf } from "./pushhooks-effects.ts";
import { againAt, TRIES } from "./pushhooks-events.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStartable from "./pushhooks-startable.ts";
import type { HookStart, Landing } from "./pushhooks.ts";

/** A register.ts put in place that names an agent to start. */
interface LandedMessage {
  readonly type: "pushhooks/landed";
  /** It, as registered: one since replaced says nothing, since the next one's message does. */
  readonly bundle: string;
  readonly attempt: number;
}

/** One hook whose agent may not start, in the notice's words. */
interface Said {
  readonly hook: string;
  /** Why, in full: what an agent reads. */
  readonly text: string;
  /** The hook, its agent and why, in a few words: what a person reads, in the notice's title. */
  readonly brief: string;
  /** Why, in a few words. */
  readonly why: string;
}

/** What's said once every try to check has failed: the page it opens asks again. */
const NOT_CHECKED: readonly Said[] = [
  {
    hook: "register.ts",
    text: "githost couldn't check whether the hooks in register.ts can start their agents. The repository's Mods page checks again when you open it",
    brief:
      "githost couldn't check whether the hooks in register.ts can start their agents. Open the Mods page to check now",
    why: "githost couldn't check",
  },
];

/** The most hooks the title says; it counts the rest. */
const TITLE_HOOKS = 3;

/** What the notice says of each start that would be refused, or wasn't checked. */
function saidOf(starts: readonly HookStart[]): Said[] {
  return starts.flatMap(({ hook, agent, problem, checked }): Said[] => {
    if (problem !== null) {
      // The rule it breaks is the same for everyone; what's so of this agent comes first.
      const [why = problem] = problem.split(", and a mod ");
      return [
        {
          hook,
          text: `won't start ${agent} now: ${problem}`,
          brief: `${hook} won't start ${agent}: ${why}`,
          why,
        },
      ];
    }
    // To whoever put it in place, unchecked is only an agent past MAX_HOMES owners.
    if (checked) return [];
    const why = `register.ts names agents of more than ${String(PushHooksStartable.MAX_HOMES)} owners`;
    return [
      {
        hook,
        text: `githost didn't check whether it can start ${agent}: ${why}`,
        brief: `${hook} may not start ${agent}: githost didn't check, since ${why}`,
        why,
      },
    ];
  });
}

/** The notice's title: people are shown nothing else a hook says (github-shapes' changeWords). */
function titleOf(said: readonly Said[]): string {
  const [first] = said;
  // One reason for all of them, such as the credential it landed with, is said once.
  if (
    first !== undefined &&
    said.length > 1 &&
    said.every((s) => s.why === first.why)
  )
    return `${String(said.length)} of register.ts's hooks won't start their agents: ${first.why}`;
  const more = said.length - TITLE_HOOKS;
  return [
    ...said.slice(0, TITLE_HOOKS).map((s) => s.brief),
    ...(more > 0 ? [`and ${String(more)} more`] : []),
  ].join("; ");
}

/** The notice to whoever landed it. */
function noticeTo(
  context: Repo.Context,
  bundle: string,
  landing: Landing,
  said: readonly Said[],
  now: number,
): Inbox.Delivery {
  return {
    ...noticeOf(
      context,
      {
        event: `landed.${landing.new}.${bundle}`,
        subject: {
          // A thread for each landing: what an earlier one said may no longer be so.
          id: `register.ts|${landing.new}`,
          title: titleOf(said),
          // The repository's mods page: each start as it stands now, for whoever opens it.
          url: `/repos/${String(context.entity.repoId)}/mods`,
        },
        on:
          landing.pull === null
            ? "as register.ts was put in place"
            : `as #${String(landing.pull)} put register.ts in place`,
        said: said.map((x) => [x.hook, x.text] as const),
      },
      now,
    ),
    // Heard at an agent's next pause: a lander that's asleep isn't woken to be told.
    reach: "send",
  };
}

/** pushhooks/landed: never lets a throw out. */
async function receiveLanded(
  access: Repo.ContextAccess,
  m: LandedMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const registration = PushHooksSql.selectRegistration(sql);
  const landing = PushHooksSql.selectLanding(sql);
  const accountId = landing?.act.accountId ?? null;
  const finish = (): void =>
    context.storage.transactionSync(() => QueueSql.finish(sql));
  if (
    registration?.bundle !== m.bundle ||
    landing === null ||
    accountId === null ||
    accountId <= 0
  )
    return finish();
  let said: readonly Said[];
  try {
    said = saidOf(
      await PushHooksStartable.startsOf(context, registration, landing.act, {
        id: accountId,
        kind: Acts.kindOf(landing.act),
      }),
    );
  } catch (error) {
    if (m.attempt < TRIES)
      return context.storage.transactionSync(() => {
        QueueSql.enqueue<LandedMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
            failing: true,
          },
        );
        QueueSql.finish(sql);
      });
    console.error("pushhooks: a landing's starts not checked", error);
    said = NOT_CHECKED;
  }
  if (said.length === 0) return finish();
  const now = Date.now();
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo !== undefined)
      ReplicationOps.inboxOutbox(context, repo, now).put(
        Notify.inboxDest(accountId),
        {
          type: "inbox/delivery",
          at: now,
          delivery: noticeTo(context, m.bundle, landing, said, now),
        },
      );
    QueueSql.finish(sql);
  });
}

const landedPolicies: Queue.Policies<LandedMessage> = {
  "pushhooks/landed": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A register.ts put in place that names agents to start: whether each could start now, asked of their owners' homes, and one notice to whoever landed it when one couldn't, or when that couldn't be asked. Schedules its own retry; never throws.",
    // The directory 1, each owner's home ≤ 3 (PushHooksStartable.MAX_HOMES).
    cost: 4,
    rows: { read: 60, written: 15 },
  },
};

export type { LandedMessage };
export { landedPolicies as policies, receiveLanded };

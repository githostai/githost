// What a hook asked githost to do, done: its own message, queued with the record of its run
// (pushhooks-events.ts), so running the hooks and acting for them are never one alarm's work.
//
// `pushhooks/effects`, one hook's on one event: the notices' logins (directory 1) and who of them may
// read (the Tenant's roles, ≤ 4 pages of 64), and whom its comments mention (directory ≤ 2). A call that fails
// and may pass schedules it again. Then one transaction applies it all, once however often it runs, and what
// couldn't be done marks the hook's run.
//
// A notice goes to each named reader's Inbox (subject Hook, reason `hook`), as the hook's: it has no
// actor, since whoever set the hook off said none of it. A comment is written as the repository's mods
// bot, under a first line naming the hook and who answers for it: first, since nothing written after it
// can hide it (an HTML comment left open would hide a last one).
//
// An agent a notice is to, or a comment mentions, is asked to look now, as anyone's mention asks, which
// wakes it when it's asleep (wakesOf). Never the agent that set the hook off, so an agent and a hook
// don't set each other going, and at most WAKES_PER_HOUR an hour for a hook, so two agents and a hook
// don't for long; an agent past that is named on the run. Everyone else hears it at their next pause. No mod is one of the agent's own, so what
// only mods asked for waits until a budget covers the agent (the Inbox's onlyOthers).
import { isAgentId } from "@githost/directory/read";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import type { Effect, Registration } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import { mentionsOf } from "@githost/lib/mentions";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../inbox/inbox.ts";
import { answersFor, type ModLine, modLine } from "./pushhooks-about.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import { MAX_REACH } from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as PushhooksPeople from "./pushhooks-people.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { authorOf, recorded } from "../repo/acting.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { againAt, messageOf, TRIES } from "./pushhooks-events.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { EFFECTS_PER_CAUSE, WAKES_PER_HOUR } from "./pushhooks.ts";

/** The most of a notice's words its title has: all of `$.notify`'s, and the start of `$.start`'s. */
const TITLE_CHARS = 500;
/** The Tenant's roles, accounts a call (reach.ts MAX_ROLES_ACCOUNTS). */
const ROLES_PAGE = 64;

/** What's done here: starting an agent is asked of auth, in a message of its own. */
type OwnEffect = Exclude<Effect, { kind: "start" }>;

/** The mods bot on an issue and on a pull request, or why it can't comment there. */
interface Writers {
  readonly issue: CanAnswer | { readonly refused: string };
  readonly pull: CanAnswer | { readonly refused: string };
}

/** What one hook asked for about one event. */
interface EffectsMessage {
  readonly type: "pushhooks/effects";
  /** The hook's run (push_hook_runs.seq), which says what couldn't be done. */
  readonly run: number;
  readonly hook: string;
  readonly effects: readonly OwnEffect[];
  /** What its notices link to. */
  readonly url: string;
  /** What set it off, said after the hook's name: `on ines's push`. */
  readonly credit: string;
  /** What each of its acts says of itself (modLine, answersFor). */
  readonly mod: ModLine;
  /** Whose act it was, told nothing of it; null: they'd want to hear. */
  readonly quiet: string | null;
  /** The act that landed the code that ran: who answers for it. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
  /**
   * The agent a `$.start` named, when it was at work already and its one notice tells it so
   * (PushHooksStart): the run then says whether it was told.
   */
  readonly told?: string;
  /** This try, from 1. */
  readonly attempt: number;
}

/** What a hook asked for, whichever try of its message this is. */
type Asking = Omit<EffectsMessage, "type" | "attempt">;

/** The logins the notices are to, lowercased, but the one who isn't told of their own act. */
function wantedBy(m: Pick<EffectsMessage, "effects" | "quiet">): string[] {
  const named = m.effects.flatMap((e) => (e.kind === "notify" ? e.to : []));
  const quiet = m.quiet?.toLowerCase();
  return [...new Set(named.map((l) => l.toLowerCase()))].filter(
    (l) => l !== quiet,
  );
}

/**
 * Those of `wanted` (logins) who may read this repository, by login: the directory 1, then the Tenant's roles,
 * a call for each ROLES_PAGE of them.
 */
async function readersOf(
  context: Repo.Context,
  wanted: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  if (wanted.length === 0) return new Map();
  const ids = await context.ports.directory.ids(wanted);
  const accounts = [...new Set(ids.values())];
  const readers = new Set<number>();
  const repo = context.entity;
  for (let i = 0; i < accounts.length; i += ROLES_PAGE) {
    const got = await context.ports.tenant.roles(repo.tenantId, {
      repos: [repo.repoId],
      accounts: accounts.slice(i, i + ROLES_PAGE),
    });
    for (const r of got.roles)
      if (r.repoId === repo.repoId) readers.add(r.accountId);
  }
  return new Map([...ids].filter(([, id]) => readers.has(id)));
}

/** Accounts a hook named, by id, each with the first name it used. */
type Named = ReadonlyMap<number, string>;

/** Whom each of the comments mentions, by its place in `effects` (≤ 2 directory calls; none with no name). */
async function mentionsIn(
  context: Repo.Context,
  effects: readonly OwnEffect[],
): Promise<ReadonlyMap<number, Named>> {
  const names = new Map(
    effects.flatMap((e, i) =>
      e.kind === "comment" ? [[i, mentionsOf(e.body)] as const] : [],
    ),
  );
  const all = [...names.values()].flat();
  if (all.length === 0) return new Map();
  const accountOf = await PushhooksPeople.accounts(context, all);
  return new Map(
    [...names].map(([i, ns]) => [
      i,
      byId(
        ns.flatMap((n) => {
          const id = accountOf(n);
          return id === null ? [] : [[id, n] as const];
        }),
      ),
    ]),
  );
}

/** `named` by id, each with the first name it has there. */
function byId(named: readonly (readonly [number, string])[]): Named {
  const out = new Map<number, string>();
  for (const [id, name] of named) if (!out.has(id)) out.set(id, name);
  return out;
}

/**
 * The agents this hook asks to look now: those its notices are to, and the first MAX_REACH each of its
 * comments mentions, in the order it asked, as far as its hour goes. Never the one that set it off.
 * They're counted here, in the transaction that tells them, and the run names those past its hour,
 * which whoever wrote the mod can't see from outside.
 */
function wakesOf(
  sql: Repo.Context["sql"],
  m: Asking,
  readers: ReadonlyMap<string, number>,
  mentions: ReadonlyMap<number, Named>,
  now: number,
): { readonly wakes: ReadonlySet<number>; readonly held: readonly string[] } {
  const by = m.by === null ? null : ActsSql.select(sql, m.by).accountId;
  const asked = m.effects.flatMap((e, i) =>
    e.kind === "notify"
      ? e.to.flatMap((l) => {
          const id = readers.get(l.toLowerCase());
          return id === undefined ? [] : [[id, l] as const];
        })
      : [...(mentions.get(i) ?? [])]
          .filter(([id]) => isAgentId(id))
          .slice(0, MAX_REACH),
  );
  const agents = [...byId(asked)].filter(([id]) => isAgentId(id) && id !== by);
  const left = Math.max(
    0,
    WAKES_PER_HOUR - PushHooksSql.wakesLately(sql, m.hook, now),
  );
  const wakes = agents.slice(0, left).map(([id]) => id);
  PushHooksSql.insertWakes(sql, m.hook, m.run, wakes, now);
  const held = agents.slice(left).map(([, name]) => name);
  if (held.length > 0)
    PushHooksSql.headRun(
      sql,
      m.run,
      `didn't wake ${held.join(", ")}: a hook wakes agents at most ${String(WAKES_PER_HOUR)} times an hour`,
    );
  return { wakes: new Set(wakes), held };
}

/**
 * Queue what a hook asked for, in the transaction that records its run. `build`: the commit whose
 * builds set it off, over all of which a hook does at most EFFECTS_PER_CAUSE; past that its run says so
 * and does none of it. Any other event has a hook ask once, for at most a few things (EFFECT_CAPS).
 */
function askEffects(
  sql: Repo.Context["sql"],
  ask: Asking,
  build: string | null,
  now: number,
): void {
  if (ask.effects.length === 0) return;
  if (build !== null) {
    const cause = `build:${build}`;
    const had = PushHooksSql.selectSpent(sql, cause, ask.hook, now);
    if (had + ask.effects.length > EFFECTS_PER_CAUSE)
      return PushHooksSql.failRun(
        sql,
        ask.run,
        `did nothing: a hook can notify and comment at most ${String(EFFECTS_PER_CAUSE)} times about one commit's builds`,
      );
    PushHooksSql.addSpent(sql, cause, ask.hook, ask.effects.length, now);
  }
  QueueSql.enqueue<EffectsMessage>(
    sql,
    { type: "pushhooks/effects", ...ask, attempt: 1 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** pushhooks/effects: never lets a throw out. */
async function receiveEffects(
  access: Repo.ContextAccess,
  m: EffectsMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  let found: Found;
  try {
    found = {
      readers: await readersOf(context, wantedBy(m)),
      mentions: await mentionsIn(context, m.effects),
      writers: await writersOf(access, m),
    };
  } catch (error) {
    context.storage.transactionSync(() => {
      if (m.attempt < TRIES)
        QueueSql.enqueue<EffectsMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
            failing: true,
          },
        );
      else
        PushHooksSql.failRun(
          sql,
          m.run,
          `${m.told === undefined ? "did nothing" : `didn't tell ${m.told}, which was already at work`}: failed after ${String(TRIES)} tries: ${messageOf(error)}`,
        );
      QueueSql.finish(sql);
    });
    return;
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    apply(access, m, found, now);
    QueueSql.finish(sql);
  });
}

/** What an EffectsMessage's work is judged by, asked before its transaction. */
interface Found {
  readonly readers: ReadonlyMap<string, number>;
  readonly mentions: ReadonlyMap<number, Named>;
  readonly writers: Writers;
}

/** The mods bot as hook `h`'s, on issues and on pull requests. No call. `reg`: as PushHooksLanding.botMay's. */
const writersOf = async (
  access: Repo.ContextAccess,
  h: Parameters<typeof PushHooksLanding.botMay>[1],
  reg?: Pick<Registration, "permissions">,
): Promise<Writers> => ({
  issue: await PushHooksLanding.botMay(access, h, "issues:write", {}, reg),
  pull: await PushHooksLanding.botMay(access, h, "pulls:write", {}, reg),
});

/** What came of it: which comments couldn't be made, by their place in `effects`, and why; and whom it didn't wake. */
interface Applied {
  readonly refused: ReadonlyMap<number, string>;
  readonly unwoken: readonly string[];
}

/** Do what `m` asks for, in the caller's transaction; what couldn't be done is on its run too. */
function apply(
  access: Repo.ContextAccess,
  m: Asking,
  { readers, mentions, writers }: Found,
  now: number,
): Applied {
  const { context } = access;
  const { sql } = context;
  const { wakes, held } = wakesOf(sql, m, readers, mentions, now);
  const refused = new Map<number, string>();
  if (m.told !== undefined) noteTold(sql, m.run, m.told, readers);
  const repo = RepoSql.select(sql);
  const outbox =
    repo === undefined ? null : ReplicationOps.inboxOutbox(context, repo, now);
  for (const [i, e] of m.effects.entries()) {
    if (e.kind === "notify") {
      if (outbox !== null)
        notify(context, m, i, e, readers, wakes, outbox, now);
      continue;
    }
    const named = [...(mentions.get(i)?.keys() ?? [])];
    const got = comment(access, m, e, named, wakes, writers, now);
    if (got === null) continue;
    refused.set(i, got);
    PushHooksSql.failRun(sql, m.run, `couldn't comment on ${got}`);
  }
  return { refused, unwoken: held };
}

/**
 * Whether a start's agent, at work already, was told. Why not is kept with the refusals, since it
 * tells of the agent, as those do.
 */
function noteTold(
  sql: Repo.Context["sql"],
  run: number,
  agent: string,
  readers: ReadonlyMap<string, number>,
): void {
  if (readers.has(agent.toLowerCase()))
    PushHooksSql.noteRun(
      sql,
      run,
      `${agent} was already at work, so it was told instead of started`,
    );
  else
    PushHooksSql.refuseStart(
      sql,
      run,
      agent,
      `${agent} is already at work, and can't read this repository, so it wasn't told`,
    );
}

/** A name as a line of Markdown shows it: nothing in it opens a tag, code or a link. */
const plain = (s: string): string =>
  s.replace(/[^\p{L}\p{N} .,:;#@/()'_·-]/gu, "�");

/** A notice of what hooks `said`, each by name, `on` what set them off: one thread for each `subject.id`. */
function noticeOf(
  context: Pick<Repo.Context, "entity">,
  n: {
    readonly event: string;
    readonly subject: Pick<Inbox.Subject, "id" | "title" | "url">;
    readonly on: string;
    readonly said: readonly (readonly [hook: string, text: string])[];
  },
  now: number,
): Inbox.Delivery {
  const { entity } = context;
  return {
    event: `r${String(entity.repoId)}.${n.event}`,
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: { type: "Hook", ...n.subject },
    reason: "hook",
    involved: null,
    actor: null,
    retiredMentionId: null,
    watch: null,
    state: {
      v: now,
      now: Object.fromEntries(
        n.said.map(([hook, text]) => [
          `said:${hook}`,
          plain(n.on) + "\n" + text,
        ]),
      ),
      was: Object.fromEntries(n.said.map(([hook]) => [`said:${hook}`, ""])),
    },
    look: false,
    admin: false,
    at: now,
  };
}

/** One notice, to each of its readers' Inboxes. */
function notify(
  context: Repo.Context,
  m: Asking,
  i: number,
  e: Extract<Effect, { kind: "notify" }>,
  readers: ReadonlyMap<string, number>,
  wakes: ReadonlySet<number>,
  outbox: Notify.Outbox,
  now: number,
): void {
  const delivery = noticeOf(
    context,
    {
      event: `hook.${String(m.run)}.${String(i)}`,
      subject: {
        id: `${m.hook}|${e.key}`,
        title: e.text.replace(/\s+/g, " ").slice(0, TITLE_CHARS),
        url: m.url,
      },
      on: `${m.credit} · ${answersFor(m.mod)}`,
      said: [[m.hook, e.text]],
    },
    now,
  );
  for (const login of e.to) {
    const id = readers.get(login.toLowerCase());
    if (id === undefined) continue;
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: now,
      delivery: { ...delivery, reach: wakes.has(id) ? "now" : "send" },
    });
  }
}

/**
 * A hook's comment as it's kept: under the line saying which mod wrote it, first, since nothing written
 * after the line can hide it (an HTML comment left open would hide a last one).
 */
const signedBody = (m: Pick<Asking, "mod" | "hook">, body: string): string =>
  `<sub>${modLine(m.mod, m.hook)}</sub>\n\n${body}`;

/** One comment: null when it's made, else why it can't be. */
function comment(
  access: Repo.ContextAccess,
  m: Asking,
  e: Extract<Effect, { kind: "comment" }>,
  mentions: readonly number[],
  asked: ReadonlySet<number>,
  writers: Writers,
  now: number,
): string | null {
  const { sql } = access.context;
  const n = "pull" in e.on ? e.on.pull : e.on.issue;
  const body = signedBody(m, e.body);
  const no = (why: string): string => `#${String(n)}: ${why}`;
  const wakes = mentions.filter((id) => asked.has(id)).slice(0, MAX_REACH);
  const row = IssuesSql.selectRow(sql, n);
  if (row === undefined)
    return no("pull" in e.on ? "not a pull request" : "not an issue");
  if ("pull" in e.on && row.isPull === 0) return no("not a pull request");
  // Either permission comments on a pull request, as on GitHub; an issue takes issues.
  const writer =
    row.isPull === 0 || !("refused" in writers.issue)
      ? writers.issue
      : writers.pull;
  if ("refused" in writer) return no(writer.refused);
  try {
    IssuesOps.commentOn(
      access,
      // Judged as this step began (PushHooksLanding.botMay).
      recorded({
        actor: authorOf(writer),
        act: writer.act,
        role: writer.role,
        relation: "none",
      }),
      { number: n, body, mentions, now: wakes },
      now,
    );
    return null;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return no(error.message);
    throw error;
  }
}

const effectsPolicies: Queue.Policies<EffectsMessage> = {
  "pushhooks/effects": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "What one hook asked for about one event, queued with its run: its notices' readers, then all of it in one transaction, once. Schedules its own retry, and marks the run when it can't; never throws.",
    // The notices' logins 1 and readers 4, and the comments' mentions 2.
    cost: 7,
    // At most 5 notices to 50 people and 3 comments (EFFECT_CAPS), and 10 agents woken.
    rows: { read: 1600, written: 600 },
  },
};

export type { Applied, Asking, EffectsMessage, Found, Named, OwnEffect };
export {
  apply,
  mentionsIn,
  readersOf,
  ROLES_PAGE,
  signedBody,
  wantedBy,
  writersOf,
  askEffects,
  effectsPolicies as policies,
  noticeOf,
  receiveEffects,
};

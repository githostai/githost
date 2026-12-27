// What a person does to codespaces they have (githost/program#474), and what each one's machine says of
// itself, at the person's object. An act is written here and asked of the codespace's queue after
// (hear), so it's never lost, and what a page reads is so whether or not that queue answers now.
import { failureLine } from "@githost/lib/failure-line";
import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import { agentFoldersOf } from "@githost/lib/agent-folders";
import { AGENT_SIZE_ROOM } from "@githost/lib/agent-size";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { codespaceStopOf } from "@githost/lib/codespace-stop";
import type * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import {
  cloneAgent,
  hasWork,
  inWords,
  machineUnpushedOf,
  nothingUnpushed,
  unpushedCounts,
} from "@githost/lib/machine-unpushed";
import * as InboxClient from "@githost/repo/inbox";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as MachineLimitOps from "../plan/machine-limit-ops.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import * as CodespaceActor from "./codespace-actor.ts";
import * as CodespaceKeepOps from "./codespace-keep-ops.ts";
import * as CodespaceLastOps from "./codespace-last-ops.ts";
import * as CodespaceOps from "./codespace-ops.ts";
import * as CodespaceSql from "./codespace-sql.ts";
import * as CodespaceToldOps from "./codespace-told-ops.ts";
import * as Codespace from "./codespace.ts";

const isDown = (c: Codespace.Val): boolean =>
  c.state === "Shutdown" || c.state === "Failed";

/** Its state as githost has just made it: nobody else's doing, and no reason but `why`. */
const stateNow = (
  state: Codespace.Val["state"],
  at: number,
  why: string | null = null,
) => ({ state, at, why, stoppedBy: null, limited: false });

/** Each of this person's by name, once, in the order named; what `act` does to one that's there. */
function each(
  access: Account.ContextAccess,
  names: readonly string[],
  // Why it wasn't done to this one, if it wasn't.
  act: (c: Codespace.Val) => "access-ended" | "locked" | undefined,
): readonly Codespace.Acted[] {
  const { sql } = access.context;
  return [...new Set(names)].map((name): Codespace.Acted => {
    const c = Codespace.isName(name)
      ? CodespaceSql.select(sql, name)
      : undefined;
    if (c === undefined) return { name, done: false, why: "not-found" };
    const why = act(c);
    return why === undefined
      ? { name, done: true }
      : { name, done: false, why };
  });
}

/**
 * Its queue asked to bring it up (and what else `of` asks with it), shown as queued if it was down. Every way
 * a codespace is brought up goes through here: its person's Start, and their naming it for a start
 * (runner-ops `offer`). In the caller's transaction.
 */
function askUp(
  context: Account.Context,
  c: Codespace.Val,
  of: { readonly standing?: boolean; readonly letGo?: boolean },
  now: number,
): void {
  const { sql } = context;
  CodespaceLastOps.used(context, c.id, now);
  if (isDown(c)) CodespaceSql.setState(sql, c.id, stateNow("Queued", now));
  CodespaceActor.ask(sql, c.id, { ...of, up: true }, now);
}

/**
 * POST /codespaces/start: up, each that isn't, but one whose person's access to its repository ended, which
 * can't be opened, and one that's locked unless `evenIfLocked`: its person was shown that it is, and said to start it.
 * 403 `over-limit` for all of them (1 call). `letGo`: what their Stop held there goes on too; otherwise each only
 * comes up. `asBefore`: one that's locked is as it was until then: up only if it was, with their agents
 * let in only if they were, and what the lock's stop held goes on. That stands at a limit for the month too, which
 * only keeps those that were up asleep (putOrSleep): they're told as `asleep`.
 */
async function start(
  access: Account.ContextAccess,
  names: readonly string[],
  how: {
    readonly letGo: boolean;
    readonly evenIfLocked: boolean;
    readonly asBefore: boolean;
  },
): Promise<readonly Codespace.Acted[]> {
  const { context, rid } = access;
  CodespaceOps.requirePerson(access);
  let limited = false;
  if (how.asBefore) limited = !(await MachineLimitOps.hasRoom(context, rid));
  else await MachineLimitOps.requireRoom(context, rid);
  const now = Date.now();
  const asleep = new Set<string>();
  const acted = context.storage.transactionSync(() =>
    each(access, names, (c) => {
      const shut = Codespace.shutBy(c);
      if (shut === "access-ended" || (shut === "locked" && !how.evenIfLocked))
        return shut;
      // Until its queue has heard of the stop, a start would take that stop's place.
      if (
        shut === "locked" &&
        CodespaceSql.selectAsk(context.sql, c.id)?.up === false
      )
        return shut;
      if (shut === "locked") {
        CodespaceOps.requireStillIn(access, now);
        CodespaceSql.release(context.sql, c.id);
      }
      const before = how.asBefore ? c.locked : null;
      const standing = before?.stood === true ? { standing: true } : {};
      // Kept at once, as `stand` does, so its page answers the press before its queue has heard.
      if (before?.stood === true)
        CodespaceSql.pressStandingBy(context.sql, c.id, true);
      // It was asleep, so it stays so until something needs it, and what an earlier Stop held stays held.
      if (before?.wasUp === false)
        CodespaceActor.ask(context.sql, c.id, standing, now);
      else {
        askUp(
          context,
          c,
          { letGo: how.letGo || before?.stood === true, ...standing },
          now,
        );
        if (limited && (isDown(c) || c.state === "ShuttingDown"))
          asleep.add(c.name);
      }
      return undefined;
    }),
  );
  return acted.map((a) =>
    a.done && asleep.has(a.name) ? { ...a, asleep: true } : a,
  );
}

/**
 * One that's up saves and shuts, as its page says at once: `stoppedBy` an organization's owner who did it,
 * null for its person. `kept`: nobody pressed it, so its queue lets what it holds go on once access is back. In the
 * caller's transaction.
 */
function stopOne(
  context: Account.Context,
  c: Codespace.Val,
  stoppedBy: number | null,
  now: number,
  kept = false,
): void {
  // One they've just asked for is on its way up, whatever its last machine's end says.
  if (
    isDown(c) &&
    !(c.state === "Shutdown" && CodespaceSql.isWanted(context.sql, c.id, now))
  )
    return;
  CodespaceSql.setState(context.sql, c.id, {
    ...stateNow("ShuttingDown", now),
    stoppedBy,
  });
  CodespaceActor.ask(context.sql, c.id, { up: false, kept }, now);
}

/** POST /codespaces/stop: each that's up saves and shuts. */
function stop(
  access: Account.ContextAccess,
  names: readonly string[],
): readonly Codespace.Acted[] {
  const { context } = access;
  CodespaceOps.requirePerson(access);
  const now = Date.now();
  return context.storage.transactionSync(() =>
    each(access, names, (c) => {
      stopOne(context, c, null, now);
    }),
  );
}

/**
 * What the tokens `tokenIds`, revoked now, made is locked: its terminals' credentials end, it stops (stopLocked), and
 * nobody is in it until its person starts it (`start`). In the revoke's own act. One whose person's access has ended
 * is only marked, and its queue told, as nobody is in it already and it may be up to have its work kept: it stops if that comes back.
 */
function lock(
  context: Account.Context,
  tokenIds: readonly string[],
  now: number,
  own: readonly string[] = [],
): void {
  const { sql, entity } = context;
  locked(
    context,
    CodespaceSql.lock(sql, entity.accountId, tokenIds, now, own),
    now,
  );
}

/** Its person signs out everywhere: every codespace of theirs is locked (`lock`). In the sign-out's own act. */
function lockAll(context: Account.Context, now: number): void {
  locked(context, CodespaceSql.lockAll(context.sql, now), now);
}

/** Each of `ids`, locked now, stops. In the caller's transaction. */
function locked(
  context: Account.Context,
  ids: readonly string[],
  now: number,
): void {
  const { sql } = context;
  for (const id of ids) {
    const c = CodespaceSql.selectById(sql, id);
    if (c === undefined) continue;
    if (Codespace.shutBy(c) === "locked") stopLocked(context, c, now);
    else CodespaceActor.ask(sql, id, {}, now);
  }
  CodespaceActor.queueExpiry(sql);
}

/** `c`, which is locked, stops, and its agents may not work there. In the caller's transaction. */
function stopLocked(
  context: Account.Context,
  c: Codespace.Val,
  now: number,
): void {
  CodespaceActor.ask(context.sql, c.id, { standing: false }, now);
  stopOne(context, c, null, now);
  CodespaceSql.setExpiry(context.sql, c.id);
}

/**
 * `c`, up though its person's access has ended, stops once its work is kept: nothing is left for its machine to do.
 * Never before, since that would cut the keep off. In the caller's transaction.
 */
function stopKept(
  context: Account.Context,
  c: Codespace.Val,
  now: number,
): void {
  if (
    Codespace.shutBy(c) !== "access-ended" ||
    isDown(c) ||
    c.state === "ShuttingDown"
  )
    return;
  const keep = CodespaceSql.selectKeepOf(context.sql, c.id);
  if (keep === undefined || keep.keptAt === null) return;
  stopOne(context, c, null, now, true);
}

/** One that isn't there, or that the claim's organization has no say over: the same to whoever asked. */
const noSuch = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "No such codespace",
  });

/**
 * POST /codespaces/owner-stop: an organization's owner stops one. The claim is all it goes by: which
 * organization, which codespace, and whoever pressed Stop, which the person's log keeps.
 */
function ownerStop(access: Account.ContextAccess): Codespace.Stopped {
  const { caller, context } = access;
  const claims = caller.kind === "claims" ? caller.opened.claims : undefined;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw noSuch();
  const { id: by } = claims.acting;
  const stop = codespaceStopOf(claims.purpose);
  if (stop === undefined) throw noSuch();
  const { sql } = context;
  const now = Date.now();
  const c = CodespaceSql.selectById(sql, stop.codespaceId);
  if (c?.on?.ownerId !== stop.orgId) throw noSuch();
  // One that's down, or that its person is stopping, is left as it is, so there's nothing for the log;
  // but not one they've asked for again since.
  const stopping =
    c.state === "ShuttingDown" &&
    CodespaceSql.selectAsk(sql, c.id)?.up !== true;
  if (isDown(c) || stopping) return { state: c.state, stateAt: c.stateAt };
  return AuditActs.byCaller(access, now, () => {
    AuditSql.entry(sql, {
      what: "codespace",
      who: { kind: "account", id: context.entity.accountId },
      on: { kind: "computer", id: c.id },
      before: null,
      after: { op: "stop", org: stop.orgId },
    });
    stopOne(context, c, by, now);
    return { state: "ShuttingDown", stateAt: now };
  });
}

/**
 * POST /codespaces/standing: whether their agents may work there, as they pressed; not in one that's locked.
 * `letGo`: what their Stop held there goes on too. Kept at once, so its page answers the press; its queue hears next
 * and numbers the choice.
 */
function stand(
  access: Account.ContextAccess,
  names: readonly string[],
  on: boolean,
  letGo: boolean,
): readonly Codespace.Acted[] {
  const { context } = access;
  CodespaceOps.requirePerson(access);
  const now = Date.now();
  return context.storage.transactionSync(() =>
    each(access, names, (c) => {
      if (on && c.locked !== null) return "locked";
      CodespaceSql.pressStandingBy(context.sql, c.id, on);
      CodespaceActor.ask(context.sql, c.id, { standing: on, letGo }, now);
      return undefined;
    }),
  );
}

/**
 * One is gone, with its disk and its place on its repository's owner's list: its row, and its runner's,
 * whose queue hears of it, and why, and lets its machine and its saved copies go. In the caller's act.
 */
function removeOne(
  context: Account.Context,
  c: Codespace.Val,
  now: number,
  why: DeletedWhy,
): void {
  // Deleted for its age, what was saved of it stays for its person to download.
  if (why !== "unused") CodespaceLastOps.removed(context, c.id);
  CodespaceSql.remove(context.sql, c.id);
  RunnerOps.revokeRow(
    context,
    { accountId: context.entity.accountId, id: c.id },
    now,
    "owner",
    { deleted: why, called: c.displayName },
  );
}

/** POST /codespaces/delete: each is deleted, with everything on its disk. */
function remove(
  access: Account.ContextAccess,
  names: readonly string[],
): readonly Codespace.Acted[] {
  const { context } = access;
  CodespaceOps.requirePerson(access);
  const now = Date.now();
  return AuditActs.byCaller(access, now, () =>
    each(access, names, (c) => {
      removeOne(context, c, now, "person");
    }),
  );
}

/**
 * PATCH /codespaces/:name. Its size is its next start's; its name and idle time reach its queue at once. Kept for less time, one that's
 * asleep may be past it already: 409 `deletes-now`, unless they said that's what they want.
 */
function change(
  access: Account.ContextAccess,
  name: string,
  body: Codespace.Change,
): Codespace.Val {
  const { context } = access;
  const now = Date.now();
  return context.storage.transactionSync(() => {
    const before = CodespaceOps.requireOwn(access, name);
    CodespaceSql.setSettings(context.sql, before.id, {
      displayName: body.displayName ?? before.displayName,
      size: body.size ?? before.size,
      idleMinutes: body.idleMinutes ?? before.idleMinutes,
      retentionMinutes: body.retentionMinutes ?? before.retentionMinutes,
    });
    if (body.crashesSeen !== undefined)
      CodespaceSql.putCrashesAway(context.sql, before.id, body.crashesSeen);
    const after = CodespaceOps.requireOwn(access, name);
    if (
      after.expiresAt !== null &&
      after.expiresAt <= now &&
      after.expiresAt !== before.expiresAt &&
      !body.evenIfDue
    )
      // Thrown inside the transaction, so nothing of it is kept.
      throw new HttpError({
        status: 409,
        type: "deletes-now",
        message:
          "It has been asleep longer than that, so it would be deleted now, with everything on its disk",
      });
    // What its queue keeps of it (the name a held start's ask shows, how long it waits idle) is told now,
    // with nothing asked of it: up and standing stay as they are (`hear`, start false, no press).
    if (
      after.displayName !== before.displayName ||
      after.idleMinutes !== before.idleMinutes
    )
      CodespaceActor.ask(context.sql, before.id, {}, now);
    CodespaceActor.queueExpiry(context.sql);
    return after;
  });
}

/** Its machine's word of itself, or its queue's: an older one than what's kept changes nothing. */
function told(context: Account.Context, said: Codespace.Told): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    // Up only so that its files are saved, what its machine says of itself isn't how the codespace is.
    const its = CodespaceLastOps.hears(
      context,
      said.runner,
      said.state,
      Date.now(),
    );
    // The newest by the queue's clock, never by what the machine counts: one back with an empty disk is newer.
    if (
      its &&
      CodespaceSql.setState(sql, said.runner, { ...said, stoppedBy: null })
    ) {
      if (said.signedIn !== null)
        CodespaceSql.setSignedIn(sql, said.runner, said.signedIn);
      if (said.setup !== null)
        CodespaceSql.setSetup(sql, said.runner, said.setup);
      if (said.unpushed !== undefined)
        CodespaceSql.setUnpushed(
          sql,
          said.runner,
          said.unpushed === null
            ? null
            : (machineUnpushedOf(said.unpushed) ?? null),
        );
      const folders = agentFoldersOf(said.folders);
      if (folders !== undefined)
        CodespaceSql.setFolders(sql, said.runner, folders);
    }
    // Down, it has nothing left to save.
    if (said.state === "Shutdown" || said.state === "Failed")
      CodespaceSql.setUnsaved(sql, said.runner, null, said.at);
    // Said once, so it's kept though a newer word of its state came first.
    if (its && said.crash !== undefined)
      CodespaceSql.addCrash(sql, said.runner, said.crash);
    CodespaceSql.setStandingBy(sql, said.runner, {
      standingBy: said.standing.on,
      choice: said.standing.choice,
    });
    // Up after all, as one is whose machine was already on its way, or its agents let in from inside it as it went
    // down: neither stands while it's locked.
    const c = CodespaceSql.selectById(sql, said.runner);
    if (
      c !== undefined &&
      Codespace.shutBy(c) === "locked" &&
      (said.standing.on || !(isDown(c) || c.state === "ShuttingDown"))
    )
      stopLocked(context, c, Date.now());
    if (c !== undefined) stopKept(context, c, Date.now());
    CodespaceActor.queueExpiry(sql);
    CodespaceActor.queueLook(sql);
  });
}

/** Its queue says whom their Stop holds there now. */
function toldHeld(
  context: Account.Context,
  said: Inbound.RunnerCodespaceHeldMessage,
): void {
  CodespaceSql.setHeld(context.sql, said.runner, said.held, said.at);
}

/**
 * Its disk can't be saved, or is again. Kept up for an hour by it, its person has one notification for the whole
 * stretch (1 delivery), which its being saved again settles (1 more).
 */
async function toldUnsaved(
  access: Account.ContextAccess,
  said: Inbound.RunnerCodespaceUnsavedMessage,
): Promise<void> {
  const { context } = access;
  const before = CodespaceSql.selectById(context.sql, said.runner);
  if (before === undefined) return;
  const { unsaved } = said;
  // Before it's kept: a delivery that fails has the queue say it again, and one said twice is one line.
  const told = before.unsaved?.keptUp === true ? before.unsaved.since : null;
  if (unsaved?.keptUp === true) {
    // The engine says the same again every few minutes.
    if (told !== unsaved.since) await tellKeptUp(access, before, unsaved.since);
  } else if (unsaved === null && told !== null)
    await tellKeptUp(access, before, told, true);
  CodespaceSql.setUnsaved(context.sql, said.runner, unsaved, said.at);
}

async function tellKeptUp(
  { context, rid }: Account.ContextAccess,
  c: Codespace.Val,
  since: number,
  settled = false,
): Promise<void> {
  const { env, entity } = context;
  const id = "codespace-unsaved:" + c.id + ":" + String(since);
  await InboxClient.deliver(
    {
      InboxDomain: env.InboxDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "deliver",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid,
      }),
    },
    { accountId: entity.accountId },
    {
      event: settled ? id + ":saved" : id,
      repo: null,
      subject: {
        type: "AccountNotice",
        id,
        title: settled
          ? "Your codespace " + c.displayName + " is saved again"
          : "Your codespace " +
            c.displayName +
            " can't go to sleep, because githost can't save its files. githost keeps trying, and it stays on until then.",
        url: "/codespaces/" + encodeURIComponent(c.name),
      },
      reason: "account",
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      settled,
      admin: false,
      reach: null,
      at: Date.now(),
    },
  );
}

/**
 * Its queue is told how it is now, and what they pressed; answers its choice as it then stands. Shut to its person, it's
 * locked there: only githost's keeping its work brings its machine up, and its agents' starts wait.
 */
async function put(
  context: Account.Context,
  c: Codespace.Val,
  asked: {
    readonly start: boolean;
    readonly letGo?: boolean;
    readonly press: boolean | null;
  },
): Promise<void> {
  const { env, entity, sql } = context;
  const shut = Codespace.shutBy(c);
  const standing = await RunnerQueueClient.putCodespace(
    {
      RunnerQueueDomain: env.RunnerQueueDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "codespace",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid: crypto.randomUUID(),
      }),
    },
    {
      runnerId: c.id,
      ownerId: entity.accountId,
      name: c.name,
      displayName: c.displayName,
      capacity: AGENT_SIZE_ROOM[c.size],
      size: c.size,
      ...(c.on === null || c.on.image === null ? {} : { image: c.on.image }),
      idleMinutes: c.idleMinutes,
      start: asked.start,
      ...(asked.letGo === true ? { letGo: true } : {}),
      locked: shut !== undefined,
      ...(shut === undefined ? {} : { shut }),
      standing: { on: c.standingBy, choice: c.choice },
      ...(asked.press === null ? {} : { press: asked.press }),
    },
  );
  CodespaceSql.setStandingBy(sql, c.id, {
    standingBy: standing.on,
    choice: standing.choice,
  });
}

/** Its machine is asked to save and stop. `kept`: as its person's access ended. False: it has none, so it's shut already. */
async function down(
  context: Account.Context,
  c: Codespace.Val,
  kept: boolean,
): Promise<boolean> {
  const { env, entity } = context;
  const answer = await RunnerQueueClient.machine(
    {
      RunnerQueueDomain: env.RunnerQueueDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "machine",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid: crypto.randomUUID(),
      }),
    },
    { runnerId: c.id },
    "down",
    new Request("https://runner-queue.local/", {
      method: "POST",
      headers: kept ? { "x-githost-shut": "access-ended" } : {},
    }),
    { person: entity.accountId, zone: null },
  );
  if (answer.status === 404) return false;
  if (!answer.ok)
    throw new HttpError({
      status: answer.status,
      message: "Its machine didn't take the stop",
    });
  const said: unknown = await answer.json();
  return Reflect.get(Object(said), "stopping") !== false;
}

/**
 * Ask a codespace's queue what's still to be asked of it (2 calls at most). True when that's done, or
 * nothing is left to ask; false when it's to be tried again, and then all that was asked still waits.
 */
async function hear(context: Account.Context, id: string): Promise<boolean> {
  const { sql } = context;
  const asked = CodespaceSql.selectAsk(sql, id);
  const c = CodespaceSql.selectById(sql, id);
  if (asked === undefined || c === undefined) return true;
  // Its machine is up for its files alone: it goes down first, and says so (codespace-last-ops.ts hears).
  const waits =
    asked.up === true
      ? CodespaceLastOps.waits(context, id, Date.now())
      : undefined;
  if (waits !== undefined) {
    CodespaceActor.queueAsk(sql, id, waits);
    return true;
  }
  try {
    // A stop too: whether it's shut to its person reaches the queue only so. It never waits for that, though.
    let unheard: { readonly error: unknown } | undefined;
    try {
      await putOrSleep(context, c, asked);
    } catch (error) {
      if (asked.up !== false) throw error;
      unheard = { error };
    }
    if (asked.up === false && !(await down(context, c, asked.kept)))
      settle(context, id, asked, stateNow("Shutdown", Date.now()));
    if (unheard !== undefined) throw unheard.error;
  } catch (error) {
    // Deleted while it was asked: nothing is left to ask.
    if (error instanceof HttpError && error.type === "revoked") return true;
    console.error(failureLine("codespace/ask: failed", error));
    return false;
  }
  if (!CodespaceSql.heard(sql, id, asked))
    CodespaceActor.queueAsk(sql, id, Date.now());
  return true;
}

/**
 * A start its month's limit refuses leaves it asleep: its page asks the limit now for why
 * (`GET /machines/limit`). What they pressed stands all the same. Only one that waits for that start (askUp) is
 * put back to sleep: the queue refuses for one that's up too, or on its way, and its machine says how that is.
 */
async function putOrSleep(
  context: Account.Context,
  c: Codespace.Val,
  asked: Codespace.Ask,
): Promise<void> {
  const shut = Codespace.shutBy(c) !== undefined;
  const start = asked.up === true && !shut;
  // Shut to its person since they asked for it up, it doesn't come up for that.
  if (shut && c.state === "Queued")
    settle(context, c.id, asked, stateNow("Shutdown", Date.now()));
  try {
    await put(context, c, {
      start,
      letGo: asked.letGo,
      press: asked.standing,
    });
  } catch (error) {
    if (!(error instanceof HttpError && error.type === "over-limit"))
      throw error;
    if (CodespaceSql.selectById(context.sql, c.id)?.state === "Queued")
      settle(context, c.id, asked, stateNow("Shutdown", Date.now()));
    // The queue took the press before it refused the start, so it isn't pressed twice.
    await put(context, c, { start: false, press: null });
  }
}

/** Its state as its queue's answer has it, unless somebody has asked for something else since. */
function settle(
  context: Account.Context,
  id: string,
  asked: Codespace.Ask,
  state: ReturnType<typeof stateNow>,
): void {
  context.storage.transactionSync(() => {
    if (CodespaceSql.selectAsk(context.sql, id)?.asks !== asked.asks) return;
    CodespaceSql.setState(context.sql, id, state);
    CodespaceActor.queueExpiry(context.sql);
  });
}

const DAY_MS = 24 * 60 * 60_000;

/** How many clones with work a notice names. */
const NAMED_CLONES = 2;

/**
 * What goes with it, as far as its machine last said: how much and whose, since its person may know that they left
 * nothing there and not think of an agent's (githost/githost#924).
 */
function unpushed(c: Codespace.Val): string {
  if (c.unpushed === null) return " It may have work that was never pushed.";
  if (nothingUnpushed(c.unpushed)) return "";
  const found = c.unpushed.clones.filter(hasWork);
  if (found.length === 0) return " It may have work that was never pushed.";
  const named = found.slice(0, NAMED_CLONES).map((clone) => {
    const agent = cloneAgent(clone);
    return (
      unpushedCounts(clone) +
      " in " +
      (agent === undefined
        ? (clone.repository ?? clone.path)
        : agent + "'s folder")
    );
  });
  const rest = found.length - named.length + c.unpushed.more;
  return (
    " It has work that was never pushed: " +
    (rest === 0
      ? inWords(named)
      : named.join(", ") +
        ", and more in " +
        String(rest) +
        " other" +
        (rest === 1 ? " clone" : " clones")) +
    "."
  );
}

/**
 * Deleting `c` once its person's access ended and its work couldn't be kept in all that time
 * (codespace-keep-ops.ts): its person and its repository's owners are told it wasn't, since nothing
 * else will. One whose access came back too late for its disk is the same loss, and its person hears that.
 */
function unkept(context: Account.Context, c: Codespace.Val, now: number): void {
  if (c.accessEndedAt === null) {
    if (CodespaceSql.cameBackLate(context.sql, c.id))
      NoticeOps.record(
        context,
        "codespace-late:" + c.id,
        "Your access to the repository of your codespace " +
          c.displayName +
          " came back, but its disk lasts only about 30 days after it was last up, so the codespace is deleted now. " +
          "What you hadn't pushed couldn't be saved while your access had ended.",
        "/codespaces",
        now,
      );
    return;
  }
  const keep = CodespaceSql.selectKeepOf(context.sql, c.id);
  if (keep !== undefined && keep.keptAt !== null) return;
  NoticeOps.record(
    context,
    "codespace-unkept:" + c.id,
    "Your access to the repository of your codespace " +
      c.displayName +
      " ended, and what you hadn't pushed couldn't be saved to the repository. " +
      "The codespace is deleted now, with everything on its disk.",
    "/codespaces",
    now,
  );
  if (keep !== undefined)
    CodespaceKeepOps.tellOwners(context, c, keep, "deleted", now, now);
}

/**
 * The next whose person is to hear that it's deleted soon is told of, and the next asleep past the time
 * it's kept is deleted, if one is: its person's setting, and nobody's act.
 */
async function expire(context: Account.Context, now: number): Promise<void> {
  context.storage.transactionSync(() => {
    CodespaceLastOps.begin(context, now);
    CodespaceLastOps.over(context, now);
  });
  const [next] = CodespaceSql.listExpired(context.sql, now, 1);
  if (next !== undefined && next.accessEndedAt !== null) {
    const goes = await CodespaceToldOps.goesStill(context, next);
    if (goes !== true) {
      CodespaceActor.queueExpiry(
        context.sql,
        goes === undefined ? true : undefined,
      );
      return;
    }
  }
  // Read again: its person may have done something with it while that was asked.
  const [c] = CodespaceSql.listExpired(context.sql, now, 1);
  if (c !== undefined && c.id === next?.id) {
    const why =
      c.accessEndedAt === null && !CodespaceSql.cameBackLate(context.sql, c.id)
        ? "unused"
        : "access";
    AuditActs.act(
      context,
      {
        actor: Audit.NOBODY,
        now,
        from: { act: null, why: "codespace-kept" },
      },
      () => {
        unkept(context, c, now);
        CodespaceLastOps.goes(context, c, now);
        removeOne(context, c, now, why);
      },
    );
    // Nobody pressed anything, so only this says in the log that it went (githost#925).
    console.log("codespace/expire: deleted", c.id, why);
  }
  context.storage.transactionSync(() => {
    const soon = CodespaceSql.takeWarned(context.sql, now);
    if (
      soon !== undefined &&
      soon.expiresAt !== null &&
      !CodespaceLastOps.told(context, soon)
    ) {
      const days = Math.max(1, Math.round((soon.expiresAt - now) / DAY_MS));
      const inDays =
        " will be deleted in about " +
        (days === 1 ? "a day" : String(days) + " days") +
        ", with everything on its disk";
      // Its person's access ended and its work isn't kept: they hear it, and so do the repository's owners.
      const keep =
        soon.accessEndedAt === null
          ? undefined
          : CodespaceSql.selectKeepOf(context.sql, soon.id);
      const unsaved = keep !== undefined && keep.keptAt === null;
      NoticeOps.record(
        context,
        "codespace-ends:" + soon.id + ":" + String(soon.stateAt),
        soon.accessEndedAt === null
          ? "Your codespace " +
              soon.displayName +
              inDays +
              "." +
              (CodespaceLastOps.lookedThrough(context, soon)
                ? ""
                : unpushed(soon)) +
              Codespace.unbegunWords(soon) +
              " Open it to keep it, if your account has cloud machine time left this month."
          : "Your access to the repository of your codespace " +
              soon.displayName +
              " ended, and it" +
              inDays +
              (unsaved
                ? ". What you hadn't pushed still couldn't be saved to the repository, and githost tries again until then."
                : ", unless your access comes back before then."),
        "/codespaces/" + soon.name,
        now,
      );
      if (unsaved)
        CodespaceKeepOps.tellOwners(
          context,
          soon,
          keep,
          "soon",
          soon.expiresAt,
          now,
        );
    }
    CodespaceActor.queueExpiry(context.sql);
  });
}

export {
  askUp,
  change,
  expire,
  hear,
  lock,
  lockAll,
  ownerStop,
  remove,
  stand,
  start,
  stop,
  stopKept,
  stopLocked,
  stopOne,
  told,
  toldHeld,
  toldUnsaved,
};

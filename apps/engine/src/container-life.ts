// An agent's container through its life, or a person's own codespace's (container-domain.ts is the Durable Object around this): started
// when its agent has work, kept up while there's any, ended when there's none, and its end told to
// githost however it came. Apart from the object so a test can hold the container, the clock and
// githost in its hands.
//
// Who knows what: the agent's RunnerQueue (repo) knows whether there's work and asks for the
// container until it's taken (boot-actor.ts). githostd, inside, knows when nothing is running: it saves
// the agent's home folder and exits. This knows only that the container runs, so:
// - a boot asked for while it runs changes nothing;
// - every CHECK_MS it asks githost whether the runner still has work, which also keeps the object, and
//   so the container, from being taken for idle. One with none for IDLE_CHECKS is asked to stop
//   (SIGTERM, on which githostd saves; a codespace goes by when it was last used, codespace-awake.ts), and one still there STOP_CHECKS later is ended. That's for a
//   githostd that's stuck: a container is billed by the second whatever it does.
// - one that has run for `maxMs` is stopped the same way, working or not, so that nothing stuck spends
//   for ever. Its session is asleep then, and a message wakes it. Not a codespace, which its person may be in:
//   what bounds that is its account's machine time for the month.
// - the same check says since when its agent has been revoked, retired, stopped, out of budget or past
//   its account's machine time for the month, and one past its time is stopped whatever is running in it: a command that never ends, or something that keeps
//   the session busy, would hold it up otherwise. Nothing inside can put this off.
// - when it's gone, githost is told its runner runs nothing, so a session that was running there is
//   asleep, and a wake starts it again. Unless this asked it to stop, githost is told how it stopped
//   (`cut`): a session still running then was cut off in the middle, and githost wakes it. Told by the alarm if telling fails, or if this object wasn't in
//   memory to see it go.
//
// Interleaving: boot and the end can overlap (a container exits while another is asked for). The
// record's `start` numbers each container, and an end tells githost only while the record is still its
// own; boot tells an end it finds untold before it starts the next, so a late telling never puts the
// next one's session to sleep.
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import { MACHINE_FINISH_MS } from "@githost/lib/machine-state";
import type { Cause } from "@githost/lib/causes";
import * as AgentGithost from "./agent-githost.ts";
import { lostWords } from "@githost/lib/machine-crash";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import * as CodespaceAwake from "./codespace-awake.ts";

/** How often a running container's work is checked. */
const CHECK_MS = 60_000;
/** How often a running container's minutes are charged, so its owner sees them as they go. */
const CHARGE_MS = 60 * 60_000;
/** Checks finding no work before it's asked to stop: more than githostd needs to see it itself. */
const IDLE_CHECKS = 5;
/** Checks after that before it's ended: githostd tries its last save for up to eight minutes. */
const STOP_CHECKS = 10;
/** The same for a revoked agent's, which has nothing to finish. */
const REVOKED_STOP_CHECKS = 2;
/**
 * Refusals (401) in a row before the owner's account is taken as closed. One alone may be a deploy that
 * changed githost's signing keys and isn't live everywhere yet.
 */
const REFUSED_CALLS = 3;
/** How long a command still running has once the agent's budget is spent: most builds and deploys. */
const SPENT_MS = 30 * 60_000;
/** When telling githost of an end failed, the next try. */
const TELL_AGAIN_MS = 30_000;
/**
 * How long githost may refuse the news of an end before it's given up on, since nothing starts until it's heard: longer
 * than a deploy, when old and new code meet.
 */
const TELL_FOR_MS = 10 * 60_000;
/** The container outlives this object's absence from memory this long: several checks. */
const INACTIVE_MS = 10 * 60_000;
const SIGTERM = 15;
/** How often a codespace in use has its disk saved, so one that dies without warning loses no more than this. */
const SAVE_EVERY_MS = 30 * 60_000;
/** Saves in a row that fail before a codespace's person hears of it: one that the next check puts right is nothing to say. */
const UNSAVED_TELL = 2;
/** How long a codespace is kept up past its sleep, unsaved, before its person is told wherever they are. */
const KEPT_UP_MS = 60 * 60_000;
/**
 * How long after it was said that goes on being said, and its end once more: what githost takes can still be lost on its
 * way to the person's Account, as while a deploy has old and new code meet.
 */
const UNSAVED_AGAIN_MS = 10 * 60_000;
/** How it ended, when nothing here saw it. */
const STOPPED = "its container stopped";
/**
 * How long githostd may go without reporting before its container is taken as dead and ended. It
 * reports each minute from a thread of its own; this outlasts the saved folder's restore at a start
 * (bounded at ten minutes), before its first report.
 */
const SILENT_MS = 20 * 60_000;
/**
 * How long githostd may go without asking for work, while githost has work open for it, once it has
 * asked since this start. Its main loop asks every 25 s or so and never waits on a save, a clone or a
 * job (a report can wait minutes behind a save), so silence this long means it's gone. Longer than a
 * save on its way out after a stop nothing here asked for, which githostd bounds at eight minutes, and
 * than a deploy's changeover, which has failed githost's answers to runners for about five minutes while the
 * engine's own read went on; short enough that a wake it took and never answered is offered again
 * (the queue, on the end) before the job's bounds fail it: its boot ask gives up ten minutes after
 * the lease lapsed, two minutes after the take, and the end comes at most a check after this.
 */
const SILENT_BUSY_MS = 10 * 60_000;
/** How it ended, when githostd went silent. */
const SILENT = "githostd stopped reporting, and its container was ended";

/**
 * How long after its start a container that has never been heard from is replaced when it's asked for again: when its
 * queue gives up on it (repo's boot-actor.ts GIVE_UP_MS), so whoever asks later gets another (githost/githost#1125).
 * One nobody asks for again has SILENT_MS: slow, it may still come up.
 */
const NEVER_HEARD_MS = 10 * 60_000;
/** How it ended, when it was replaced for that. */
const NEVER_HEARD = "its machine never asked for work, and was ended";
/**
 * How long such a codespace's save may take. Whoever pressed start waits for the machine after it, for as long as the
 * queue asks (GIVE_UP_MS), and a machine that never came up is the likeliest to have a save that hangs.
 */
const NEVER_HEARD_SAVE_MS = 60_000;

/** What's kept between starts: whose it is, and the container up or last up. */
interface LifeRecord {
  readonly of: AgentGithost.MachineOf;
  /** The number of this start. */
  readonly start: number;
  /** A container was started and githost hasn't been told it ended. */
  readonly up: boolean;
  /**
   * Its start failed while the platform still counted it as running, as Cloudflare's "internal error" leaves it for a
   * moment (githost/githost#882). Once it's gone there was no container to tell githost of. Absent: it started, or
   * a check found it running after all.
   */
  readonly unstarted?: true | undefined;
  /** When it was started, ms. */
  readonly at: number;
  /** Checks in a row that found no work. */
  readonly idle: number;
  /** When a codespace was last used, as far as anything here has heard (codespace-awake.ts); absent: not since its start. */
  readonly used?: CodespaceAwake.Used | undefined;
  /** Checks since it was asked to stop; null when it hasn't been. */
  readonly stopping: number | null;
  /** Times in a row githost refused this container's runner (401). */
  readonly refused: number;
  /** How the last one failed; null when it exited as it should. */
  readonly failed: string | null;
  /** When it was seen to end, ms; absent until it is, or when the alarm found it gone. */
  readonly endedAt?: number | undefined;
  /**
   * Since when this object has reached githost without a gap, ms; absent while it can't, or before
   * its first check. githostd can't report while githost is away either, so silence counts from here.
   */
  readonly reachedSince?: number | undefined;
  /** Since when githost has refused, for good, to hear that it ended, ms; absent once it's heard. */
  readonly unheardSince?: number | undefined;
  /** Its minutes are charged up to here, ms; absent: none yet, from its start. */
  readonly chargedTo?: number | undefined;
  /**
   * Asked to stop by a person's codespace stop (askStop), not by this object's checks: a session
   * started between that ask and the container's end is cut, and so woken, as for an end nobody asked for.
   */
  readonly visitStop?: true | undefined;
  /**
   * Why a codespace is going to sleep, and how many times it's been tried, kept until its disk is saved
   * (#toSleep), so an object that restarts meanwhile goes on with it. `stopping` says it was asked to stop.
   */
  readonly sleeping?:
    | { readonly why: string; readonly tries: number }
    | undefined;
  /** The month's limit (LifeView's limitedAt) githost has heard will stop this container, ms. */
  readonly limitTold?: number | undefined;
  /**
   * A codespace's saves are failing (githost/githost#882): since when, how many in a row, and since when that has kept
   * it from its sleep. Absent: the last one was fine.
   */
  readonly unsaved?:
    | {
        readonly since: number;
        readonly tries: number;
        readonly keptUpSince?: number | undefined;
      }
    | undefined;
  /** What githost last heard of that, as JSON, or null that it's over, and when; absent: nothing, or that twice. */
  readonly unsavedTold?:
    | { readonly said: string | null; readonly at: number }
    | undefined;
}

/** When a container ran, ms: its start, and the stretch that's still to be charged. */
interface LifeRan {
  readonly start: number;
  readonly from: number;
  readonly to: number;
}

/** What's started: an agent's container, with what pays for Claude; or a codespace, whose person signs in there. */
type LifeStart =
  | {
      readonly of: AgentGithost.Of;
      readonly claude: "key" | "token";
      /** Started only to keep a stopping or retiring agent's work: it runs nothing that needs its secrets. */
      readonly finishing: boolean;
    }
  | { readonly of: AgentGithost.CodespaceOf };

/**
 * A start that can't go on, for a cause of lib's table: thrown from a start's options. `final`, it
 * would fail the same way asked again (refused); otherwise asking again may help (retry).
 */
class StartRefused extends Error {
  readonly reason: Cause;
  readonly final: boolean;
  constructor(message: string, reason: Cause, final: boolean) {
    super(message);
    this.reason = reason;
    this.final = final;
  }
}

/** Whether it's a refusal that would be the same asked again: not one for being busy. */
const isFinal = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

/** What it needs of the Durable Object and the platform. */
interface LifePorts {
  readonly container: {
    readonly running: boolean;
    signal(signo: number): void;
    destroy(): Promise<void>;
    monitor(): Promise<void>;
    setInactivityTimeout(ms: number): Promise<void>;
  };
  /**
   * Start it (container-start.ts), returning once the platform has taken the start. `handed` is called as it's
   * handed over, with everything it starts with ready.
   */
  readonly start: (what: LifeStart, handed: () => void) => Promise<void>;
  /** It's gone: the next start starts another (StartOnce.forget). */
  readonly forget: () => void;
  readonly read: () => LifeRecord | undefined;
  readonly write: (record: LifeRecord) => void;
  readonly alarmAt: (ms: number | null) => Promise<void>;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  /** The longest an agent's container runs, ms. A codespace has none: it would end under its person's hands. */
  readonly maxMs: number;
  readonly githost: AgentGithost.Githost;
  /** Whether someone is in an agent's machine now (machine-door.ts): that's work, so it isn't stopped as idle. */
  readonly visiting?: () => boolean;
  /** What a codespace's sleep takes. Never asked of an agent's container, whose githostd saves its home itself. */
  readonly codespace?: {
    /** Its person's idle time, ms. */
    idleMs(): number;
    /** When it was last used, as githostd tells it (machine-door.ts used); undefined when it can't be asked. */
    used(): Promise<CodespaceAwake.Used | undefined>;
    /** Its agents asleep and nothing writing (machine-door.ts rest). */
    rest(): Promise<"rested" | "busy" | "unanswered">;
    /** It isn't stopping after all: githostd takes jobs again. */
    rise(): Promise<void>;
    /** Its whole disk saved (saved-disk.ts). */
    save(): Promise<unknown>;
    /** The save under way isn't waited for, by the next start either: its container is being ended. */
    letGo(): void;
    /** The disk saved last. */
    saved(): { readonly at: number } | undefined;
  };
}

/** How a boot went: up, with how the one before it failed; or not, and whether asking again may help. */
type LifeBooted =
  | {
      readonly kind: "up";
      readonly failed: string | null;
      /** This start called off a stop, so the machine that was up never went down. */
      readonly stays?: true | undefined;
    }
  | {
      readonly kind: "refused" | "retry";
      readonly message: string;
      /** Why, as a key of lib's causes table, where it's known. */
      readonly cause?: Cause | undefined;
    };

/** What a check hears from githost of the agent. */
interface LifeView {
  readonly busy: boolean;
  /** Since when, ms; null when it isn't. */
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly stoppedAt: number | null;
  readonly spentAt: number | null;
  /**
   * When the machine time its account has for the month runs out, ms: githost works it out ahead, so it
   * may be still to come, and counts only once it's past.
   */
  readonly limitedAt: number | null;
  /** When githostd was last heard, reporting or asking for work, ms; null when it never has been. */
  readonly seenAt: number | null;
  /** When it last asked for work, ms; null when it never has. */
  readonly askedAt: number | null;
}

const NO_WORK: LifeView = {
  busy: false,
  revokedAt: null,
  retiredAt: null,
  stoppedAt: null,
  spentAt: null,
  limitedAt: null,
  seenAt: null,
  askedAt: null,
};

/**
 * Why a container started at `at` should be stopped now, whatever it's doing. Counted from its start
 * when that's later: one started since is there for a stop or a retire, and has to have time for it.
 */
function overdue(view: LifeView, at: number, now: number): string | undefined {
  const past = (since: number | null, ms: number): boolean =>
    since !== null && now - Math.max(since, at) >= ms;
  if (cutOff(view, at)) return "revoked";
  if (past(view.retiredAt, MACHINE_FINISH_MS)) return "retired";
  if (past(view.stoppedAt, MACHINE_FINISH_MS)) return "stopped";
  if (past(view.spentAt, SPENT_MS)) return "budget";
  if (past(view.limitedAt, MACHINE_FINISH_MS)) return "machine-time";
  return undefined;
}

/**
 * Whether a container started at `at` has nothing to finish, its agent being revoked. One started since for an agent
 * that's retired too is there to make downloads of what the agent left (githost#780), and has a retired one's time.
 */
const cutOff = (view: LifeView, at: number): boolean =>
  view.revokedAt !== null && (view.retiredAt === null || at < view.revokedAt);

/** Whether the month's machine time has run out by `now`. */
const limited = (view: LifeView, now: number): boolean =>
  view.limitedAt !== null && view.limitedAt <= now;

/** What pays for an agent's Claude, which its boot asked for. */
function claudeOf(spend: AgentGithost.Spend | undefined): "key" | "token" {
  if (spend?.may !== true) throw new Error("container boot: no Claude key");
  return spend.kind;
}

const textOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

class ContainerLife {
  readonly #ports: LifePorts;
  #booting: Promise<LifeBooted> | null = null;
  #telling: Promise<boolean> | null = null;
  #sleep: Promise<void> | null = null;

  constructor(ports: LifePorts) {
    this.#ports = ports;
  }

  /** This object came back to memory with its container running: watch it again. */
  async resume(): Promise<void> {
    const record = this.#ports.read();
    if (record === undefined || !this.#ports.container.running) return;
    this.#watch(record.start);
    // A restarted object starts without one; the interception stays in place (Cloudflare's docs).
    await this.#ports.container.setInactivityTimeout(INACTIVE_MS);
  }

  /**
   * Have the container up for `of`. One boot at a time: asks meanwhile share its answer. `pressed`: its person
   * pressed start and still waits, which calls off a stop that hasn't been signaled yet.
   */
  async boot(of: AgentGithost.MachineOf, pressed = false): Promise<LifeBooted> {
    const stays = pressed && (await this.#callOff());
    this.#booting ??= this.#boot(of).finally(() => {
      this.#booting = null;
    });
    const booted = await this.#booting;
    return stays && booted.kind === "up" ? { ...booted, stays } : booted;
  }

  /** A codespace going to sleep stays up: true. One already signaled ends, and githost asks for it again. */
  async #callOff(): Promise<boolean> {
    const ports = this.#ports;
    const record = ports.read();
    if (
      record?.up !== true ||
      record.sleeping === undefined ||
      record.stopping !== null
    )
      return false;
    ports.write({ ...record, sleeping: undefined });
    // One under way sees it once its disk is saved (#restSaveStop).
    if (this.#sleep === null) await ports.codespace?.rise();
    return true;
  }

  async #boot(of: AgentGithost.MachineOf): Promise<LifeBooted> {
    const ports = this.#ports;
    const askedAt = ports.now();
    const before = ports.read();
    if (ports.container.running && before?.up === true) {
      // Running for the platform isn't up yet: it's gone in a moment, or the next check takes it as up.
      if (before.unstarted === true)
        return {
          kind: "retry",
          message: before.failed ?? "the container couldn't start",
        };
      if (await this.#neverHeard(before)) {
        const ended = await this.#endSilent(before, NEVER_HEARD);
        return {
          kind: "retry",
          message: ended
            ? "its machine never asked for work, so it gets another"
            : "its machine never asked for work, and couldn't be ended yet",
        };
      }
      // Somebody wants a codespace that's up: as clear an act as there is.
      if (!("agentId" in of)) this.#use(before, ports.now());
      return { kind: "up", failed: before.failed };
    }
    if (before?.up === true && !(await this.#tellEnd(before, STOPPED)))
      return {
        kind: "retry",
        message: "githost didn't hear that the last container ended",
      };
    const [asked, seen] = await Promise.allSettled([
      "agentId" in of
        ? AgentGithost.spendOf(ports.githost, of, { start: true })
        : undefined,
      this.#view(of),
    ]);
    const view = seen.status === "fulfilled" ? seen.value : undefined;
    if (view === "refused") {
      // Kept where a check keeps it, so a closed account is given up on, and a moment's refusal isn't.
      const refused = (before?.refused ?? 0) + 1;
      ports.write({
        of,
        start: before?.start ?? 0,
        up: false,
        at: before?.at ?? 0,
        idle: 0,
        stopping: null,
        refused,
        failed: before?.failed ?? null,
      });
      return refused >= REFUSED_CALLS
        ? {
            kind: "refused",
            message:
              "githost refused its container: the account it belongs to is closed",
          }
        : { kind: "retry", message: "githost refused its container" };
    }
    if (asked.status === "rejected" || view === undefined) {
      for (const one of [asked, seen])
        if (one.status === "rejected")
          console.error(
            failureLine(
              `container boot: may it run ${String(AgentGithost.accountOf(of))}`,
              one.reason,
            ),
          );
      return {
        kind: "retry",
        message:
          "agentId" in of
            ? "githost couldn't check this agent's Claude key and budget"
            : "githost couldn't check whether this codespace may start",
      };
    }
    const spend = asked.value;
    // Nothing it does would work, so it isn't started, and the person is told why.
    if (spend?.may === false)
      return { kind: "refused", message: spend.message };
    // Asked here, where every container starts, because a new one has SPENT_MS of its own: whatever
    // asked for it, such as a job taken and never answered, would otherwise get past the budget. One
    // that's stopping or retiring is started to keep its work, and has MACHINE_FINISH_MS.
    if (view.stoppedAt === null && view.retiredAt === null) {
      if (view.spentAt !== null)
        return { kind: "refused", message: "its budget is spent" };
      if (limited(view, ports.now()))
        return {
          kind: "refused",
          message:
            "its account's cloud machines reached their limit for the month",
        };
    }
    const refusedKey =
      spend === undefined
        ? undefined
        : await AgentGithost.keyRefused(ports.githost, spend);
    if (refusedKey !== undefined)
      return { kind: "refused", message: refusedKey };
    const failed = before?.failed ?? null;
    const record = {
      of,
      start: (before?.start ?? 0) + 1,
      up: true,
      at: ports.now(),
      idle: 0,
      stopping: null,
      refused: 0,
      failed,
    };
    // Written before the start: an object that dies between them finds it, and tells an end that
    // changes nothing, where one not written would leave a container nobody checks.
    ports.write(record);
    await ports.alarmAt(ports.now() + CHECK_MS);
    const handed = { at: record.at };
    try {
      await ports.start(
        "agentId" in of
          ? {
              of,
              claude: claudeOf(spend),
              finishing: view.stoppedAt !== null || view.retiredAt !== null,
            }
          : { of },
        () => {
          handed.at = ports.now();
        },
      );
      await ports.container.setInactivityTimeout(INACTIVE_MS);
    } catch (error) {
      ports.forget();
      const why = "the container couldn't start (" + textOf(error) + ")";
      const running = ports.container.running;
      ports.write({
        ...record,
        up: running,
        failed: why,
        ...(running ? { unstarted: true } : {}),
      });
      if (running) this.#watch(record.start);
      return error instanceof StartRefused
        ? {
            kind: error.final ? "refused" : "retry",
            message: error.message,
            cause: error.reason,
          }
        : { kind: "retry", message: why };
    }
    this.#watch(record.start);
    // Which part of a slow start was githost's and which the platform's, in ms: checking that it may run, getting
    // ready what it starts with, and the platform taking it. The machine's own first line says when it was up.
    console.log(
      JSON.stringify({
        event: "container-started",
        ...AgentGithost.saidOf(of),
        checked: record.at - askedAt,
        prepared: handed.at - record.at,
        taken: ports.now() - handed.at,
      }),
    );
    return { kind: "up", failed };
  }

  /**
   * Whether a running container has had NEVER_HEARD_MS, githost within reach all that time, and its githostd has
   * neither reported nor asked for work since it started. Not on a guess: when githost can't say, no. One asked to
   * stop meanwhile, as idle, too: it did no work to save on its way out.
   */
  async #neverHeard(record: LifeRecord): Promise<boolean> {
    const from = Math.max(record.at, record.reachedSince ?? Infinity);
    if (this.#ports.now() - from < NEVER_HEARD_MS) return false;
    const view = await this.#view(record.of).catch(() => undefined);
    if (view === undefined || view === "refused") return false;
    return Math.max(view.seenAt ?? 0, view.askedAt ?? 0) < record.at;
  }

  /**
   * End a container whose githostd is gone or never came, and tell githost. A codespace's disk is its person's, so
   * it's saved first, and one that can't be saved stays up, unless nobody can have been in it: it's never been
   * heard from, and its door doesn't answer. False: it stays, or it ended meanwhile.
   */
  async #endSilent(record: LifeRecord, why: string): Promise<boolean> {
    const ports = this.#ports;
    console.log(
      JSON.stringify({
        event: "container-silent",
        ...AgentGithost.saidOf(record.of),
        why,
      }),
    );
    if (!("agentId" in record.of)) {
      await ports.alarmAt(ports.now() + CHECK_MS);
      const saving = this.#saved(record.of);
      // Undefined: still under way.
      const saved = await (why === NEVER_HEARD
        ? Promise.race([
            saving,
            ports.wait(NEVER_HEARD_SAVE_MS).then(() => undefined),
          ])
        : saving);
      if (
        saved !== true &&
        (why !== NEVER_HEARD || (await ports.codespace?.used()) !== undefined)
      )
        return false;
      if (saved === undefined) ports.codespace?.letGo();
    }
    const after = ports.read();
    if (after === undefined || after.start !== record.start || !after.up)
      return false;
    const last = {
      ...record,
      unsaved: after.unsaved,
      failed: why,
      endedAt: ports.now(),
    };
    ports.write(last);
    await ports.container.destroy().catch((error: unknown) => {
      console.error(
        failureLine(
          `container silent: ending it ${String(AgentGithost.accountOf(record.of))}`,
          error,
        ),
      );
    });
    await this.#tellEnd(last, why);
    return true;
  }

  #watch(start: number): void {
    const ended = (failed: string | null): void => {
      void this.#ended(start, failed).catch((error: unknown) => {
        // The alarm tells it: the record still says it's up.
        console.error(failureLine(`container end ${String(start)}`, error));
      });
    };
    this.#ports.container.monitor().then(
      () => {
        ended(null);
      },
      (error: unknown) => {
        ended("its container stopped (" + textOf(error) + ")");
      },
    );
  }

  /**
   * End it for good, and when its last run was: for whoever has it forgotten to charge, since githost takes no
   * more calls from a deleted codespace's machine. Undefined once githost has taken that end, or if it never ran;
   * asked again, the same.
   */
  async end(): Promise<LifeRan | undefined> {
    const ports = this.#ports;
    if (ports.container.running) await ports.container.destroy();
    const record = ports.read();
    if (record === undefined) return undefined;
    // Given up on telling isn't told: githost refused that end each time. A start it refused has no end.
    const untold =
      (record.up && record.unstarted !== true) ||
      (record.endedAt !== undefined &&
        (record.refused >= REFUSED_CALLS || record.unheardSince !== undefined));
    if (!untold) return undefined;
    const endedAt = record.endedAt ?? ports.now();
    if (record.endedAt === undefined) ports.write({ ...record, endedAt });
    return {
      start: record.at,
      from: record.chargedTo ?? record.at,
      to: endedAt,
    };
  }

  /** Container `start` is gone, and how. */
  async #ended(start: number, failed: string | null): Promise<void> {
    const record = this.#ports.read();
    // Seen to end already (a silent one, ended by the check, which tells it): nothing to add.
    if (
      record === undefined ||
      record.start !== start ||
      !record.up ||
      record.endedAt !== undefined
    )
      return;
    // One this stopped didn't fail, however it exited.
    const last = {
      ...record,
      failed: record.stopping === null ? failed : null,
      endedAt: this.#ports.now(),
    };
    this.#ports.write(last);
    // How often one ends with nobody asking is counted from these.
    console.log(
      JSON.stringify({
        event: "container-ended",
        ...AgentGithost.saidOf(record.of),
        asked: record.stopping !== null,
        why: wordsShown(failed ?? STOPPED),
        ran: last.endedAt - record.at,
      }),
    );
    await this.#tellEnd(last, failed ?? STOPPED);
  }

  /**
   * Tell githost the container is gone; false when it didn't hear, and the alarm tries again. Shared
   * while one is under way, so that none is still on its way when the next container starts.
   */
  #tellEnd(record: LifeRecord, how: string): Promise<boolean> {
    this.#telling ??= this.#tell(record, how).finally(() => {
      this.#telling = null;
    });
    return this.#telling;
  }

  async #tell(record: LifeRecord, how: string): Promise<boolean> {
    const ports = this.#ports;
    ports.forget();
    if (record.unstarted === true) {
      // Whoever asked for the start has heard that it failed, and asks again. Told as an end, it would count as a crash.
      const now = ports.read();
      if (now?.start === record.start) {
        ports.write({ ...now, up: false, unstarted: undefined });
        await ports.alarmAt(null);
      }
      return true;
    }
    let heard = false;
    // No answer leaves the count where it was: only an answer says whether githost still refuses.
    let refused = ports.read()?.refused ?? 0;
    let unheardSince = record.unheardSince;
    const ran = {
      start: record.at,
      from: record.chargedTo ?? record.at,
      to: record.endedAt ?? ports.now(),
    };
    try {
      // Cut off, its session is woken to go on; not one whose agent shouldn't be running. A codespace's
      // stop asked for no session's end: one that started meanwhile is cut (repo's cutOff wakes only
      // a running one).
      const unasked = record.stopping === null || record.visitStop === true;
      const view = unasked ? await this.#view(record.of) : NO_WORK;
      const cut =
        unasked &&
        view !== "refused" &&
        view.revokedAt === null &&
        view.retiredAt === null &&
        view.stoppedAt === null &&
        view.spentAt === null &&
        !limited(view, ports.now());
      // A codespace's disk comes back as it was last saved: its person is told, and so is an agent it cut off.
      // One that never came up lost nothing, and its person waits for the next: no crash to tell.
      const came = !(
        record.endedAt !== undefined && record.failed === NEVER_HEARD
      );
      const crashed =
        cut && came && record.stopping === null && "codespace" in record.of;
      const savedAt = ports.codespace?.saved()?.at ?? null;
      const since =
        crashed && savedAt !== null
          ? "; its files are as they were " +
            lostWords((record.endedAt ?? ports.now()) - savedAt) +
            " before that"
          : "";
      const response =
        view === "refused"
          ? undefined
          : await AgentGithost.callAs(
              ports.githost,
              record.of,
              "POST",
              "/api/runner/ended",
              // When it ran: its minutes, charged to its owner's once.
              {
                ...(cut ? { cut: how + since } : {}),
                ...(crashed ? { crash: { saved_at: savedAt } } : {}),
                // Only one seen to end says how: `failed` is the last start's until then.
                ...(cut &&
                record.endedAt !== undefined &&
                record.failed !== null
                  ? { failed: true }
                  : {}),
                ran_start: ran.start,
                ran_from: ran.from,
                ran_to: ran.to,
              },
            );
      await response?.body?.cancel();
      refused =
        response === undefined || response.status === 401 ? refused + 1 : 0;
      if (response?.ok === true) unheardSince = undefined;
      else if (response !== undefined && isFinal(response.status))
        unheardSince ??= ports.now();
      // Refused for good, there's nobody to tell.
      heard =
        response?.ok === true ||
        refused >= REFUSED_CALLS ||
        (response !== undefined &&
          isFinal(response.status) &&
          unheardSince !== undefined &&
          ports.now() - unheardSince >= TELL_FOR_MS);
      // Its next start goes over this record, and with it what was never charged.
      if (heard && response?.ok !== true)
        console.error(
          JSON.stringify({
            event: "container-end-unheard",
            ...AgentGithost.saidOf(record.of),
            status: response?.status ?? 401,
            ran,
          }),
        );
    } catch (error) {
      console.error(
        failureLine(
          `container end: telling githost ${String(AgentGithost.accountOf(record.of))}`,
          error,
        ),
      );
    }
    const now = ports.read();
    if (now === undefined || now.start !== record.start) return heard;
    ports.write({
      ...now,
      up: !heard,
      refused,
      unheardSince,
      // Given up on, it's still known when it ended (`end`).
      endedAt: heard ? ran.to : now.endedAt,
    });
    await ports.alarmAt(heard ? null : ports.now() + TELL_AGAIN_MS);
    return heard;
  }

  /**
   * Charge a running container's minutes so far, each CHARGE_MS: its owner sees them as they go, and
   * its end charges only the rest. One call. A charge githost doesn't take is charged with the next.
   */
  async #charge(record: LifeRecord): Promise<void> {
    const ports = this.#ports;
    const from = record.chargedTo ?? record.at;
    const to = ports.now();
    if (to - from < CHARGE_MS) return;
    try {
      const response = await AgentGithost.callAs(
        ports.githost,
        record.of,
        "POST",
        "/api/runner/ran",
        { ran_start: record.at, ran_from: from, ran_to: to },
      );
      await response.body?.cancel();
      if (!response.ok) return;
    } catch (error) {
      console.error(
        failureLine(
          `container minutes ${String(AgentGithost.accountOf(record.of))}`,
          error,
        ),
      );
      return;
    }
    const after = ports.read();
    if (after?.start === record.start) ports.write({ ...after, chargedTo: to });
  }

  /**
   * Tell githost, once, that the month's machine time has run out and when this container stops for it,
   * so whoever is working in it hears while there's time to finish. Each container says it for itself:
   * githost would otherwise have an account's every running agent to tell at once. One call; one
   * githost doesn't take is made again at the next check.
   */
  async #tellLimit(record: LifeRecord, limitedAt: number): Promise<void> {
    const ports = this.#ports;
    try {
      const response = await AgentGithost.callAs(
        ports.githost,
        record.of,
        "POST",
        "/api/runner/limited",
        { ends_at: Math.max(limitedAt, record.at) + MACHINE_FINISH_MS },
      );
      await response.body?.cancel();
      if (!response.ok) return;
    } catch (error) {
      console.error(
        failureLine(
          `container limit ${String(AgentGithost.accountOf(record.of))}`,
          error,
        ),
      );
      return;
    }
    const after = ports.read();
    if (after?.start === record.start)
      ports.write({ ...after, limitTold: limitedAt });
  }

  /**
   * A person stopped its codespace (program#394) while its agent was asleep: asked to stop as an idle
   * one is (SIGTERM, on which githostd saves and exits), once, and ended STOP_CHECKS later if it's still
   * there. "busy" when githost says its runner has a job open or a session that isn't asleep, or
   * doesn't answer (a stop never ends work: the agent's own stop does that); "down" when it isn't up.
   * A session started after that check is cut, and repo wakes it (#tell). One call.
   *
   * A codespace is its person's to stop whatever runs there: its agents' conversations are kept and they sleep,
   * so it's asked at once, and nothing is cut.
   */
  async askStop(why: string): Promise<"stopping" | "busy" | "down"> {
    const ports = this.#ports;
    const up = (): LifeRecord | undefined => {
      const r = ports.read();
      return r === undefined ||
        !r.up ||
        this.#booting !== null ||
        !ports.container.running
        ? undefined
        : r;
    };
    const before = up();
    if (before === undefined) return "down";
    if (before.stopping !== null) return "stopping";
    if (!("agentId" in before.of)) {
      // Not waited for: a full disk takes minutes to save.
      void this.#toSleep(before, why);
      return "stopping";
    }
    const view = await this.#view(before.of).catch((error: unknown) => {
      console.error(
        failureLine(
          `container stop: githost's view ${String(AgentGithost.accountOf(before.of))}`,
          error,
        ),
      );
      return undefined;
    });
    if (view === undefined || view === "refused" || view.busy) return "busy";
    // Read afresh: it can end, or be asked by its checks, while this awaits.
    const record = up();
    if (record === undefined || record.start !== before.start) return "down";
    if (record.stopping !== null) return "stopping";
    this.#signalStop(record, why, { visitStop: true });
    return "stopping";
  }

  /** Save a codespace's disk; false when it couldn't be, and then nothing may end its container. */
  async #saved(of: AgentGithost.MachineOf): Promise<boolean> {
    const start = this.#ports.read()?.start;
    const note = (failed: boolean): void => {
      const now = this.#ports.read();
      if (now === undefined || now.start !== start || !now.up) return;
      const { unsaved } = now;
      if (failed)
        this.#ports.write({
          ...now,
          unsaved: {
            ...unsaved,
            since: unsaved?.since ?? this.#ports.now(),
            tries: (unsaved?.tries ?? 0) + 1,
          },
        });
      else if (unsaved !== undefined)
        this.#ports.write({ ...now, unsaved: undefined });
    };
    try {
      await this.#ports.codespace?.save();
      note(false);
      return true;
    } catch (error) {
      console.error(
        failureLine(`codespace disk: not saved ${of.runnerId}`, error),
      );
      note(true);
      return false;
    }
  }

  /**
   * Its person hears that a codespace's disk can't be saved, and that it's saved again (githost/githost#882): as each
   * changes, at the next check where githost didn't take it, and again UNSAVED_AGAIN_MS later. One call, or none.
   */
  async #tellUnsaved(): Promise<void> {
    const ports = this.#ports;
    const record = ports.read();
    if (record === undefined || !record.up || "agentId" in record.of) return;
    const savedAt = ports.codespace?.saved()?.at ?? null;
    // githostd asks for saves too: one of those may have gone through since.
    const unsaved =
      savedAt !== null && savedAt > (record.unsaved?.since ?? Infinity)
        ? undefined
        : record.unsaved;
    const stopping =
      record.stopping !== null ||
      (record.sleeping !== undefined &&
        !CodespaceAwake.isAsleepWhy(record.sleeping.why));
    const said: MachineUnsaved | null =
      unsaved === undefined || (unsaved.tries < UNSAVED_TELL && !stopping)
        ? null
        : {
            since: unsaved.since,
            savedAt,
            stopping,
            keptUp:
              ports.now() - (unsaved.keptUpSince ?? Infinity) >= KEPT_UP_MS,
          };
    const telling = said === null ? null : JSON.stringify(said);
    const told = record.unsavedTold;
    if (unsaved !== record.unsaved) ports.write({ ...record, unsaved });
    if (telling === (told?.said ?? null)) {
      if (told === undefined || ports.now() - told.at < UNSAVED_AGAIN_MS)
        return;
    }
    try {
      const response = await AgentGithost.callAs(
        ports.githost,
        record.of,
        "POST",
        "/api/runner/unsaved",
        {
          at: ports.now(),
          unsaved:
            said === null
              ? null
              : {
                  since: said.since,
                  saved_at: said.savedAt,
                  stopping: said.stopping,
                  kept_up: said.keptUp,
                },
        },
      );
      await response.body?.cancel();
      if (!response.ok) return;
    } catch (error) {
      console.error(
        failureLine(`codespace unsaved: telling ${record.of.runnerId}`, error),
      );
      return;
    }
    const after = ports.read();
    if (after?.start === record.start)
      ports.write({
        ...after,
        unsavedTold:
          telling === null && told?.said === null
            ? undefined
            : { said: telling, at: ports.now() },
      });
  }

  /**
   * Put a codespace to sleep: its agents come to rest, its disk is saved, and only then is it asked to stop.
   * The save may take minutes, as a full disk's does (saved-disk.ts SAVE_LIMIT_MS). One that couldn't be saved stays
   * up, and the next check tries again. One going to sleep because nobody uses it stays up if somebody does meanwhile.
   */
  #toSleep(record: LifeRecord, why: string): Promise<void> {
    this.#sleep ??= this.#restSaveStop(record, why)
      .then(() => this.#tellUnsaved())
      .catch((error: unknown) => {
        // The next check tries again: the record still says it's going to sleep.
        console.error(
          failureLine(`codespace sleep ${record.of.runnerId}`, error),
        );
      })
      .finally(() => {
        this.#sleep = null;
      });
    return this.#sleep;
  }

  async #restSaveStop(record: LifeRecord, why: string): Promise<void> {
    const ports = this.#ports;
    const { codespace } = ports;
    const from = ports.now();
    const tries = (record.sleeping?.tries ?? 0) + 1;
    ports.write({ ...record, sleeping: { why, tries } });
    // Something there is still under way, and githostd has gone back to work: a while later, then, but
    // not for ever, or a job that's stuck would keep it up past its month's time.
    if ((await codespace?.rest()) === "busy" && tries < STOP_CHECKS) return;
    const saved = await this.#saved(record.of);
    const used = CodespaceAwake.isAsleepWhy(why)
      ? await codespace?.used()
      : undefined;
    // Read afresh: it can end while this awaits.
    const now = ports.read();
    if (
      now === undefined ||
      now.start !== record.start ||
      !now.up ||
      !ports.container.running
    )
      return;
    const last = this.#usedOf(now, used);
    // Only what ends that wait: a page talking to itself is why one goes to sleep as unused.
    const wanted =
      (why === "idle" && last.signAt >= from) ||
      (why === "unused" && last.actAt >= from) ||
      // Its person pressed start (#callOff). A check clears the other two's itself.
      (!CodespaceAwake.isAsleepWhy(why) && now.sleeping === undefined);
    // `sleeping` stays till the next check, which has it rise again in case this one isn't heard.
    if (wanted) ports.write({ ...now, used: last });
    else if (now.unsaved !== undefined)
      ports.write({
        ...now,
        unsaved: {
          ...now.unsaved,
          keptUpSince: now.unsaved.keptUpSince ?? from,
        },
      });
    if (wanted || !saved) await codespace?.rise();
    else this.#signalStop(now, why, {});
  }

  /** Whether a codespace in use has gone SAVE_EVERY_MS without a save. One nobody has used since isn't saved again. */
  #saveDue(record: LifeRecord): boolean {
    const last = Math.max(this.#ports.codespace?.saved()?.at ?? 0, record.at);
    return (
      this.#ports.now() - last >= SAVE_EVERY_MS &&
      this.#usedOf(record, undefined).signAt > last
    );
  }

  /** When a codespace was last used: its start, what's kept, and what githostd just said. */
  #usedOf(
    record: LifeRecord,
    said: CodespaceAwake.Used | undefined,
  ): CodespaceAwake.Used {
    const start = { actAt: record.at, signAt: record.at };
    const kept = CodespaceAwake.later(start, record.used ?? start);
    return said === undefined ? kept : CodespaceAwake.later(kept, said);
  }

  /** Keep that somebody clearly used it at `at`. */
  #use(record: LifeRecord, at: number): void {
    const used = CodespaceAwake.later(this.#usedOf(record, undefined), {
      actAt: at,
      signAt: at,
    });
    this.#ports.write({ ...record, used });
  }

  /** Ask githostd to save and exit, and keep that it was asked. */
  #signalStop(
    record: LifeRecord,
    why: string,
    how: Pick<LifeRecord, "visitStop">,
  ): void {
    this.#ports.write({ ...record, stopping: 0, ...how });
    console.log(
      JSON.stringify({
        event: "container-stop",
        ...AgentGithost.saidOf(record.of),
        why,
      }),
    );
    this.#ports.container.signal(SIGTERM);
  }

  async check(): Promise<void> {
    const ports = this.#ports;
    const record = ports.read();
    if (record === undefined || !record.up || this.#booting !== null) {
      if (this.#booting !== null) await ports.alarmAt(ports.now() + CHECK_MS);
      return;
    }
    // Read afresh each time: it can end while this awaits.
    const running = (): boolean => ports.container.running;
    if (!running()) {
      await this.#tellEnd(record, STOPPED);
      return;
    }
    // Still running a check after its start failed: it came up after all, and its end is told like any other's.
    if (record.unstarted === true)
      ports.write({ ...record, unstarted: undefined });
    const seen = await this.#view(record.of).catch((error: unknown) => {
      console.error(
        failureLine(
          `container check ${String(AgentGithost.accountOf(record.of))}`,
          error,
        ),
      );
      return undefined;
    });
    const own = "agentId" in record.of ? undefined : ports.codespace;
    const said = await own?.used();
    const read = ports.read();
    if (read === undefined || read.start !== record.start || !read.up) return;
    // githost answered; a gap (no answer, or a refusal) starts the count again when it next does.
    const reached = seen !== undefined && seen !== "refused";
    const now: LifeRecord = {
      ...read,
      reachedSince: reached ? (read.reachedSince ?? ports.now()) : undefined,
    };
    // Running to the platform, but githostd hasn't been heard for SILENT_MS while githost could hear
    // it (counted from githost's return after an outage, which silences every runner), or hasn't asked
    // for work open for it for SILENT_BUSY_MS: whatever runs there, it isn't githostd taking jobs (seen
    // when everything in it was killed but the platform's view). Its session would be held for its
    // longest stretch, a day, so it's ended, and its session woken.
    const since = (at: number | null): number =>
      ports.now() -
      Math.max(at ?? now.at, now.at, now.reachedSince ?? ports.now());
    if (
      seen !== undefined &&
      seen !== "refused" &&
      now.stopping === null &&
      (since(seen.seenAt) >= SILENT_MS ||
        (seen.busy &&
          seen.askedAt !== null &&
          seen.askedAt >= now.at &&
          since(seen.askedAt) >= SILENT_BUSY_MS))
    ) {
      await this.#endSilent(now, SILENT);
      return;
    }
    const refused = seen === "refused" ? now.refused + 1 : 0;
    // Nothing is stopped on a guess: no answer, or a refusal that may pass, counts as work.
    const view: LifeView =
      refused >= REFUSED_CALLS
        ? { ...NO_WORK, revokedAt: 0 }
        : seen === undefined || seen === "refused"
          ? { ...NO_WORK, busy: true }
          : seen;
    const idle = view.busy || ports.visiting?.() === true ? 0 : now.idle + 1;
    // An agent at work is a clear act, so the hours it's kept up for begin as its turn ends.
    const worked = { actAt: ports.now(), signAt: ports.now() };
    const last = this.#usedOf(now, said);
    const used =
      own === undefined
        ? undefined
        : view.busy
          ? CodespaceAwake.later(last, worked)
          : last;
    const sleeps =
      used === undefined || own === undefined
        ? { at: idle >= IDLE_CHECKS ? 0 : Infinity, why: "idle" }
        : CodespaceAwake.sleepsAt(used, own.idleMs());
    // Its person's stop stands until the disk is saved; whether anybody uses it is judged again each time.
    const asked = CodespaceAwake.isAsleepWhy(now.sleeping?.why)
      ? undefined
      : now.sleeping;
    const why =
      asked?.why ??
      overdue(view, now.at, ports.now()) ??
      (own === undefined && ports.now() - now.at >= ports.maxMs
        ? "ran-its-longest"
        : sleeps.at <= ports.now()
          ? sleeps.why
          : undefined);
    // Once asked to stop it isn't asked again, nor let off: githostd is on its way out.
    const ask = now.stopping === null && why !== undefined;
    // A codespace is asked only once its disk is saved (#toSleep).
    const agents = "agentId" in now.of;
    const stopping =
      now.stopping !== null ? now.stopping + 1 : ask && agents ? 0 : null;
    ports.write({ ...now, idle, stopping, refused, used, sleeping: asked });
    await ports.alarmAt(ports.now() + CHECK_MS);
    await this.#charge(now);
    if (
      view.limitedAt !== null &&
      limited(view, ports.now()) &&
      stopping === null &&
      now.limitTold !== view.limitedAt
    )
      await this.#tellLimit(now, view.limitedAt);
    if (!running()) return;
    if (!agents) {
      await this.#codespaceCheck(now, stopping, why, view);
    } else if (ask) {
      console.log(
        JSON.stringify({
          event: "container-stop",
          ...AgentGithost.saidOf(now.of),
          why,
        }),
      );
      ports.container.signal(SIGTERM);
    } else if (
      stopping !== null &&
      stopping >= (cutOff(view, now.at) ? REVOKED_STOP_CHECKS : STOP_CHECKS)
    )
      await ports.container.destroy();
  }

  /**
   * The rest of a codespace's check: put to sleep when it's time, saved now and then while it's used, and
   * ended when it was asked to stop and hasn't, with what it wrote since saved too. A revoked one is no
   * different: githost takes refusals in a row as revoked (REFUSED_CALLS), which a deploy of auth can cause,
   * so its disk is saved before it ends, and an account that's really closed takes its disks with it.
   */
  async #codespaceCheck(
    record: LifeRecord,
    stopping: number | null,
    why: string | undefined,
    view: LifeView,
  ): Promise<void> {
    const { container } = this.#ports;
    if (stopping !== null) {
      const checks =
        view.revokedAt === null ? STOP_CHECKS : REVOKED_STOP_CHECKS;
      if (stopping < checks) return;
      if (await this.#saved(record.of)) await container.destroy();
      else await this.#tellUnsaved();
      return;
    }
    const now = this.#ports.read();
    if (now === undefined || now.start !== record.start || !now.up) return;
    if (why !== undefined) await this.#toSleep(now, why);
    else {
      // It was going to sleep and somebody came back, or this object restarted on the way.
      if (record.sleeping !== undefined) await this.#ports.codespace?.rise();
      if (now.unsaved?.keptUpSince !== undefined)
        this.#ports.write({
          ...now,
          unsaved: { ...now.unsaved, keptUpSince: undefined },
        });
      if (this.#saveDue(now)) await this.#saved(now.of);
      await this.#tellUnsaved();
    }
  }

  /**
   * Whether the runner has a job open or a session up, and since when its agent shouldn't be running. "refused" is a
   * 401: the owner's account is closed, or looks it for a moment (REFUSED_CALLS). Throws when githost doesn't answer.
   */
  async #view(of: AgentGithost.MachineOf): Promise<LifeView | "refused"> {
    const response = await AgentGithost.callAs(
      this.#ports.githost,
      of,
      "GET",
      "/api/runner",
    );
    if (response.status === 401) {
      await response.body?.cancel();
      return "refused";
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("githost answered " + String(response.status));
    }
    const view: unknown = await response.json();
    const jobs: unknown = Reflect.get(Object(view), "open_jobs");
    const sessions: unknown = Reflect.get(Object(view), "sessions");
    const ends: unknown = Reflect.get(Object(view), "ends");
    const since = (name: string): number | null => {
      const at: unknown = Reflect.get(Object(ends), name);
      return typeof at === "number" ? at : null;
    };
    const at = (name: string): number | null => {
      const ms: unknown = Reflect.get(Object(view), name);
      return typeof ms === "number" ? ms : null;
    };
    return {
      busy:
        jobs !== 0 ||
        !Array.isArray(sessions) ||
        sessions.some(
          (s: unknown) => Reflect.get(Object(s), "state") !== "asleep",
        ),
      revokedAt: since("revoked_at"),
      retiredAt: since("retired_at"),
      stoppedAt: since("stopped_at"),
      spentAt: since("spent_at"),
      limitedAt: since("limited_at"),
      seenAt: at("seen_at"),
      askedAt: at("asked_at"),
    };
  }
}

export type {
  LifeBooted as Booted,
  LifePorts as Ports,
  LifeRan as Ran,
  LifeRecord as Record,
  LifeStart as Start,
};
export {
  CHARGE_MS,
  CHECK_MS,
  ContainerLife,
  IDLE_CHECKS,
  INACTIVE_MS,
  NEVER_HEARD,
  NEVER_HEARD_MS,
  NEVER_HEARD_SAVE_MS,
  KEPT_UP_MS,
  UNSAVED_AGAIN_MS,
  REFUSED_CALLS,
  REVOKED_STOP_CHECKS,
  SILENT_BUSY_MS,
  SILENT_MS,
  SAVE_EVERY_MS,
  SPENT_MS,
  STOP_CHECKS,
  StartRefused,
  TELL_AGAIN_MS,
};

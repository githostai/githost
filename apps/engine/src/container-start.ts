// A Container's start, once however many calls ask for it at the same time (EngineDomain).
// Its waits are a list, so the asks are bounded (routes.ts HEALTH_WAITS_MS).
//
// A start yields before it calls `start()` (the egress to intercept, the keys to derive), and the
// Container doesn't report `running` until then. So a second call arriving meanwhile, such as a
// push right behind the info/refs that started the engine, must wait for the start in flight, not
// begin its own: a second `start()` throws "start() cannot be called on a container that is
// already running", which the push answered as a 502.
import { failureLine } from "@githost/lib/failure-line";
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";

/** What a start uses of a Container: workers-types' `Container` has all of it. */
export interface Startable<Egress> {
  readonly running: boolean;
  interceptOutboundHttp(addr: string, binding: Egress): Promise<void>;
  start(options?: ContainerStartupOptions): void;
  setInactivityTimeout(durationMs: number): Promise<void>;
}

/** How to start one kind of Container and tell when it's ready. */
export interface StartPlan<Egress> {
  /** For errors: "Engine", "Runner". */
  name: string;
  /** Its calls to each of `hosts`, answered by `egress`: its only way out, unless it has the internet. */
  out: { hosts: readonly string[]; egress: () => Egress };
  /**
   * Whether it reaches the internet. The engine doesn't: it parses bytes anyone may have sent, and
   * needs nothing there. A CI runner does, as GitHub's do (runner-start.ts).
   */
  internet: boolean;
  /** Its image, instance and environment; `internet` is said above, not here. */
  options: () => Promise<ContainerStartupOptions>;
  idleMs: number;
  /**
   * Whether it answers yet (its /health); a throw counts as not yet. Null for one that listens on no
   * port: an agent's, which asks githost for its work, is ready when it asks.
   */
  healthy: (() => Promise<boolean>) | null;
  /** What it waits after each ask that wasn't answered: as many asks as waits. */
  waitsMs: readonly number[];
  /**
   * Told as soon as `start()` has returned, before anything after it can fail: where a start that may
   * have worked is recorded and its Container watched.
   */
  started?: () => void;
  /**
   * Ends a Container that was already running when this began to wait, and answered none of its asks: one that
   * had a whole wait before, or outlived its object. Left up, every later start would wait for the same one
   * (githost/githost#1125). One that this start began is left for the next to find: it may only be slow.
   */
  end?: () => Promise<void>;
  /** Told once a Container this start began answers: how long it took from `start()`, and on which ask. */
  up?: (ms: number, ask: number) => void;
}

/** What taking up a running Container again uses of it. */
export interface Resumable {
  readonly running: boolean;
  setInactivityTimeout(durationMs: number): Promise<void>;
  inspect(): Promise<{ image: string } | null>;
}

/** How long an object's constructor waits for its Container to be taken up again. */
const RESUME_LIMIT_MS = 3_000;

/**
 * Take up a Container that outlived its object, in the object's constructor: a deploy restarts every
 * object and leaves its Container running, without the timeout, which each object sets for itself
 * (Cloudflare's docs), so it would be stopped soon after the next call. What's intercepted stays.
 * With `image`, the one this deploy starts: whether the Container runs another, so the caller can
 * replace it when its work allows. Nothing else ever would: it keeps the image it started with.
 * Neither a failure here nor an answer that never comes stops the object, which can still serve:
 * its constructor waits for this, and every call for its constructor.
 */
export async function resumeContainer(
  c: Resumable | undefined,
  idleMs: number,
  image?: string,
  limitMs: number = RESUME_LIMIT_MS,
): Promise<{ stale: boolean }> {
  if (c === undefined || !c.running) return { stale: false };
  const resumed = async (): Promise<{ stale: boolean }> => {
    await c.setInactivityTimeout(idleMs);
    if (image === undefined) return { stale: false };
    // "" while it starts, when it isn't known.
    const runs = (await c.inspect())?.image ?? "";
    return { stale: runs !== "" && runs !== image };
  };
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    late.reject(new Error(`no answer in ${String(limitMs)} ms`));
  }, limitMs);
  try {
    return await Promise.race([resumed(), late.promise]);
  } catch (e) {
    console.error(failureLine("container: not taken up again", e));
    return { stale: false };
  } finally {
    clearTimeout(timer);
  }
}

/** The platform's refusal of a second `start()`, which means the Container is already started. */
const ALREADY_RUNNING = /already running/i;

/**
 * Start the Container unless it runs, then wait until it answers. Sharing the Container with
 * nothing else, the start is never doubled by this object (StartOnce); a Container already
 * running when `start()` is reached, or refused as already running, is taken as started.
 */
export async function startContainer<Egress>(
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
): Promise<void> {
  // Read afresh each time: the Container's state moves while this awaits.
  const running = (): boolean => c.running;
  let began: number | undefined;
  if (!running()) {
    // One egress for every host, made only when the Container isn't running: whatever it holds for this start
    // (an agent's boot id) stays the start's, however often this object is rebuilt while it runs.
    const egress = plan.out.egress();
    for (const host of plan.out.hosts)
      await c.interceptOutboundHttp(host, egress);
    const options = await plan.options();
    options.enableInternet = plan.internet;
    if (!running()) {
      try {
        c.start(options);
      } catch (e) {
        if (!ALREADY_RUNNING.test(String(e))) throw e;
      }
      began = Date.now();
      plan.started?.();
    }
    await c.setInactivityTimeout(plan.idleMs);
  }
  const { healthy } = plan;
  if (healthy === null) return;
  for (const [i, wait] of plan.waitsMs.entries()) {
    try {
      if (await healthy()) {
        if (began !== undefined) plan.up?.(Date.now() - began, i + 1);
        return;
      }
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, wait));
  }
  const { end } = plan;
  if (began === undefined && end !== undefined && running()) {
    await end();
    throw new Error(
      `${plan.name}: container did not become healthy, though it was running before, so it was ended`,
    );
  }
  throw new Error(
    `${plan.name}: container did not become healthy (${running() ? "still running" : "not running"})`,
  );
}

/** How long a start that failed waits to hear from the Container itself why. */
const REASON_LIMIT_MS = 10_000;

/**
 * startContainer, for a Container whose end is watched from its start, answering whether it's up and,
 * if not, why. `start()` only checks its options, so a Container that then can't come up (its image,
 * the platform's capacity) fails the call after it with "The container has not been started", which
 * says nothing (2026-12-19). What its monitor says is the reason: `started` records the start and
 * answers how the Container ended, once it has. One still running after that refusal did come up, and
 * `refused` says what was refused: its inactivity timeout, which its caller sets again.
 */
export async function startWatched<Egress>(
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
  started: () => Promise<string>,
  limitMs: number = REASON_LIMIT_MS,
): Promise<{ up: true; refused?: string } | { up: false; why: string }> {
  let end: Promise<string> | undefined;
  try {
    await startContainer(c, {
      ...plan,
      started: () => {
        end = started();
      },
    });
    return { up: true };
  } catch (e) {
    const refused = e instanceof Error ? e.message : String(e);
    if (end === undefined) return { up: false, why: refused };
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => {
      late.resolve(undefined);
    }, limitMs);
    const why = await Promise.race([end, late.promise]);
    clearTimeout(timer);
    if (why !== undefined) return { up: false, why: `${refused}; ${why}` };
    return c.running ? { up: true, refused } : { up: false, why: refused };
  }
}

/** One start in flight, shared by every call that needs the Container meanwhile. */
export class StartOnce {
  #starting: Promise<void> | null = null;
  #up = false;
  #runs = 0;

  /** How many starts this object has asked for: a new number is a new Container, with an empty disk. */
  get runs(): number {
    return this.#runs;
  }

  /**
   * Resolves once the Container answers. A start that finished, its Container gone since (it
   * slept, crashed or was stopped), starts it again. A start still in flight is never replaced,
   * though the Container doesn't report `running` yet.
   */
  ready<Egress>(c: Startable<Egress>, plan: StartPlan<Egress>): Promise<void> {
    if (this.#up && !c.running) this.forget();
    if (this.#starting !== null) return this.#starting;
    this.#runs++;
    // Only while it's still the start in flight: its Container may have been stopped since (forget), as `end` does,
    // and another begun by a call that waited for the stop, which every later call must share.
    const starting: Promise<void> = startContainer(c, plan).then(
      () => {
        if (this.#starting === starting) this.#up = true;
      },
      (e: unknown) => {
        if (this.#starting === starting) this.#starting = null;
        throw e;
      },
    );
    this.#starting = starting;
    return starting;
  }

  /** The Container is being stopped: the next call starts it. */
  forget(): void {
    this.#starting = null;
    this.#up = false;
  }
}

/**
 * `ready`, and where that start's own Container runs but never answered, `plan.end` and one more start, which gets
 * another machine. For a Container that holds nothing yet: of 519 that came up for jobs, two took over 30 s, and
 * one that hasn't by the end of the waits seldom does (githost/githost#1125). One that isn't running was refused or
 * went away, as when there's no room for it, so its caller's own pause stands. `wanted`: whether it still is.
 */
export async function readyOrAnother<Egress>(
  starts: StartOnce,
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
  wanted: () => boolean,
): Promise<void> {
  try {
    await starts.ready(c, plan);
  } catch (e) {
    if (plan.end === undefined || !c.running || !wanted()) throw e;
    console.warn(
      failureLine(`${plan.name}: ended, and another started in its place`, e),
    );
    await plan.end();
    await starts.ready(c, plan);
  }
}

/** How long a caller is asked to wait after a refused start, in seconds (main's). */
export const NOT_STARTED_RETRY_S = 5;

/**
 * `starts.ready`, or the 503 a refused start answers, with Retry-After: the account's Containers are
 * all in use, or this one never became healthy. Never a bare 500:
 * a caller retries it, and repo hands git's client the same.
 */
export async function readyOrRefused<Egress>(
  starts: StartOnce,
  c: Startable<Egress>,
  plan: StartPlan<Egress>,
  /** Given, a Container that never answers is replaced once first (readyOrAnother). */
  wanted?: () => boolean,
): Promise<void> {
  try {
    if (wanted === undefined) await starts.ready(c, plan);
    else await readyOrAnother(starts, c, plan, wanted);
  } catch (e) {
    throw new HttpError({
      status: 503,
      type: "not-started",
      message: `${plan.name}: the container couldn't start (${e instanceof Error ? e.message : String(e)}). Try again shortly.`,
      retryAfter: NOT_STARTED_RETRY_S,
    });
  }
}

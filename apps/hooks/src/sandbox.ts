// The code that runs inside the Dynamic Worker beside the mod's file
// (docs/contributing/mods.md, "How a hook runs"). It is shipped as source: `sandboxRuntime.toString()`, so the
// function must be self-contained: no imports, nothing from outside its body (types are erased).
// It never throws across the call: every hook's throw is caught here and returned as a run.
import type { Dollar } from "./mods.ts";
import {
  EVENTS,
  type DoorAnswer,
  type DoorAsk,
  type Effect,
  type EngineChange,
  type HookChange,
  type HookEvent,
  type Outcome,
  type PreReceiveEvent,
  type SandboxEventInput,
  type SandboxEventResult,
  type SandboxInput,
  type SandboxRefResult,
  type SandboxRegisterResult,
  type Schedule,
  type Verdict,
} from "./types.ts";

/** What a mod's file exports, as the runtime reads it. */
export interface ProgramModule {
  register?: unknown;
  permissions?: unknown;
}

export interface Runtime {
  register(mod: ProgramModule): Promise<SandboxRegisterResult>;
  preReceive(
    mod: ProgramModule,
    input: SandboxInput,
  ): Promise<SandboxRefResult[]>;
  /** `door`: the run's way out (door.ts); absent where nothing may call. */
  event(
    mod: ProgramModule,
    input: SandboxEventInput,
    door?: SandboxDoor,
  ): Promise<SandboxEventResult>;
}

/** The door as the runtime holds it: a stub, whose answers are data. */
export interface SandboxDoor {
  fetch(ask: DoorAsk): Promise<DoorAnswer>;
}

/** What a hook that reacts sees: the webhook's body, and which event it is. */
type Happened = { readonly event: string } & Readonly<Record<string, unknown>>;

/** The runtime, over the events a mod may name (types.ts EVENTS, handed in as data). */
export function sandboxRuntime(events: readonly string[]): Runtime {
  type Next = (e?: PreReceiveEvent) => Promise<Verdict>;
  type HookFn = (
    $: { log(...parts: unknown[]): void },
    e: PreReceiveEvent,
    next: Next,
  ) => unknown;
  type CatchFn = (
    err: unknown,
    $: { log(...parts: unknown[]): void },
    e: PreReceiveEvent,
    next: Next,
  ) => unknown;
  interface Entry {
    name: string;
    event: HookEvent;
    ref: string[] | null;
    paths: string[] | null;
    content: boolean;
    partial: boolean;
    work: boolean;
    from: "anyone" | null;
    /** A login, or the event's assignee or requested reviewer among agents its globs match. */
    start: string | { assignee: string[] } | { reviewer: string[] } | null;
    /** A `schedule` hook's: when, its `at` filled in. */
    schedule: Schedule | null;
    /** Where its `$.fetch` may call. */
    fetch: readonly ("githost" | "https")[] | null;
    fn: HookFn;
    onError: CatchFn | null;
  }
  const LOG_LINES = 20;
  const LOG_CHARS = 200;
  const MESSAGE_CHARS = 2000;
  // As types.ts EFFECT_CAPS (this function ships as source, so it can't import them); repo holds
  // them again (pushhooks-check.ts).
  const CAPS = {
    told: 250,
    each: 5,
    comments: 3,
    starts: 1,
    startChars: 4000,
    commentChars: 8192,
    textChars: 500,
    keyChars: 100,
  };
  // Self-contained (see above), so not text-cut.ts: the same "…" at the end of what's cut.
  const cut = (s: string, n: number): string =>
    s.length > n ? `${s.slice(0, n - 1)}…` : s;

  const strings = (v: unknown, what: string): string[] | null => {
    if (v === undefined) return null;
    const list: unknown[] | null =
      typeof v === "string" ? [v] : Array.isArray(v) ? (v as unknown[]) : null;
    const out: string[] = [];
    for (const x of list ?? [null])
      if (typeof x === "string") out.push(x);
      else throw new Error(`${what} is a string or a list of strings`);
    return out;
  };

  /** Why `event` can't be registered for: naming its actions when it has some, else every event. */
  const noSuch = (event: unknown): string => {
    const base = typeof event === "string" ? (event.split(".")[0] ?? "") : "";
    const actions = events.filter((x) => x.startsWith(`${base}.`));
    const can = (list: readonly string[]) =>
      list.map((x) => JSON.stringify(x)).join(", ");
    return `on(${JSON.stringify(event)}): a mod can use the events ${
      actions.length > 0
        ? can([base, ...actions])
        : `${can(events.filter((x) => !x.includes(".")))}, and one action of an event, as in "issues.labeled"`
    }`;
  };

  // As types.ts startProblem says it (this ships as source); repo checks the answer again.
  const START_GLOB = /^[\w.*-]{1,99}\/[\w.*-]{1,99}$/;
  const START_GLOBS = 20;
  const ON_ISSUES = [
    "issues",
    "issue_comment",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "pull_request_review_thread",
  ];
  const NAMED_START =
    "start is one agent's whole login, its owner's name first: \"ines/fixer\", or {assignee: globs} or {reviewer: globs}";
  /** A matcher's `start`, checked: a login, a pick with its globs as a list, or null for none. */
  const startOf = (event: string, v: unknown): Entry["start"] => {
    if (v === undefined) return null;
    if (typeof v === "string") {
      if (/^[A-Za-z0-9][\w.-]{0,98}\/[A-Za-z0-9][\w.-]{0,98}$/.test(v))
        return v;
      if (v === "assignee" || v === "reviewer")
        throw new Error(
          `start: "${v}" says which agents nowhere: list them, as start: {${v}: "owner/*"}`,
        );
      throw new Error(NAMED_START);
    }
    if (typeof v !== "object" || v === null || Array.isArray(v))
      throw new Error(NAMED_START);
    const keys = Object.keys(v);
    const [by] = keys;
    if (keys.length !== 1 || (by !== "assignee" && by !== "reviewer"))
      throw new Error(
        "start: {assignee: globs} or {reviewer: globs}, one of them",
      );
    const given = (v as Record<string, unknown>)[by];
    const list =
      typeof given === "string" ? [given] : Array.isArray(given) ? given : [];
    if (
      list.length === 0 ||
      list.length > START_GLOBS ||
      !list.every((g) => typeof g === "string" && START_GLOB.test(g))
    )
      throw new Error(
        `start: {${by}: globs}: one to ${START_GLOBS} agents' logins, each side a name or *: "acme/*"`,
      );
    const base = event.split(".")[0] ?? "";
    const can =
      by === "assignee" ? ON_ISSUES : ON_ISSUES.filter((x) => x !== "issues");
    if (!can.includes(base))
      throw new Error(
        by === "assignee"
          ? `start: {assignee}: ${event} isn't about an issue or a pull request, which is where assignees are`
          : `start: {reviewer}: ${event} isn't about a pull request, which is where review requests are`,
      );
    const globs = list as string[];
    return by === "assignee" ? { assignee: globs } : { reviewer: globs };
  };

  // As types.ts scheduleProblem says it (this ships as source); repo checks the answer again.
  /** A `schedule` matcher's `every` and `at`, checked, with `at`'s default filled in. */
  const scheduleOf = (m: Record<string, unknown>): Schedule => {
    const every = m.every;
    if (every !== "hour" && every !== "day" && every !== "week")
      throw new Error(
        'on("schedule", {every, at?}, hook): every is "hour", "day" or "week" (an hour at the shortest)',
      );
    const at = m.at === undefined ? (every === "hour" ? ":00" : "00:00") : m.at;
    if (every === "hour") {
      if (typeof at !== "string" || !/^:[0-5][0-9]$/.test(at))
        throw new Error('at: for every: "hour", the minute past it, as ":15"');
    } else if (
      typeof at !== "string" ||
      !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(at)
    )
      throw new Error(`at: for every: "${every}", a UTC time, as "07:00"`);
    return { every, at };
  };

  // As types.ts fetchProblem says it (this ships as source); repo checks the answer again.
  /** A matcher's `fetch`, checked: where the hook may call, or null for nowhere. */
  const fetchOf = (v: unknown, declares: boolean): Entry["fetch"] => {
    if (v === undefined) return null;
    const list = strings(v, "fetch") ?? [];
    const targets = list.filter(
      (t): t is "githost" | "https" => t === "githost" || t === "https",
    );
    if (
      targets.length === 0 ||
      targets.length !== list.length ||
      new Set(targets).size !== targets.length
    )
      throw new Error(
        'fetch: says where a hook can call, as ["githost"] (this repository\'s API), ["https"] (any public https address) or both',
      );
    if (!declares && targets.includes("githost"))
      throw new Error(
        'fetch: ["githost"] needs the file to say what its hooks may do, as export const permissions = { issues: "write" }',
      );
    return targets;
  };

  /** Run register(on), collecting the hooks in order. */
  const collect = async (mod: ProgramModule): Promise<Entry[]> => {
    if (typeof mod.register !== "function")
      throw new Error("the file must export function register(on)");
    const entries: Entry[] = [];
    const names = new Set<string>();
    const on = (event: unknown, a: unknown, b?: unknown) => {
      if (typeof event !== "string" || !events.includes(event))
        throw new Error(noSuch(event));
      const keys =
        event === "pre-receive"
          ? ["ref", "paths", "content", "partial", "name"]
          : event === "push"
            ? [
                "ref",
                "paths",
                "content",
                "partial",
                "work",
                "start",
                "fetch",
                "name",
              ]
            : event === "schedule"
              ? ["every", "at", "start", "fetch", "name"]
              : ["from", "start", "fetch", "name"];
      const fn = b === undefined ? a : b;
      const m = (b === undefined ? {} : (a ?? {})) as Record<string, unknown>;
      if (typeof fn !== "function")
        throw new Error("on(event, matcher?, hook): the hook is a function");
      if (typeof m !== "object" || Array.isArray(m))
        throw new Error(
          `on(event, matcher?, hook): the matcher is an object: {${keys.map((k) => `${k}?`).join(", ")}}`,
        );
      for (const k of Object.keys(m))
        if (!keys.includes(k))
          throw new Error(
            `matcher key ${JSON.stringify(k)}: a matcher for ${event} has ${keys.join(", ")}`,
          );
      if (m.from !== undefined && m.from !== "anyone")
        throw new Error(
          'from: "anyone", or left out for only people who can write here',
        );
      const start = startOf(event, m.start);
      const schedule = event === "schedule" ? scheduleOf(m) : null;
      const given =
        typeof m.name === "string" && m.name !== ""
          ? m.name
          : typeof fn.name === "string" && fn.name !== ""
            ? fn.name
            : `${event}#${entries.length + 1}`;
      let name = given;
      for (let n = 2; names.has(name); n++) name = `${given}#${n}`;
      names.add(name);
      const entry: Entry = {
        name,
        event: event as HookEvent,
        ref: strings(m.ref, "ref"),
        paths: strings(m.paths, "paths"),
        content: m.content === true,
        partial: m.partial === true,
        work: m.work === true,
        from: m.from === "anyone" ? "anyone" : null,
        start,
        schedule,
        fetch: fetchOf(m.fetch, mod.permissions !== undefined),
        fn: fn as HookFn,
        onError: null,
      };
      entries.push(entry);
      return {
        catch(handler: unknown) {
          if (typeof handler !== "function")
            throw new Error(".catch(handler): the handler is a function");
          entry.onError = handler as CatchFn;
        },
      };
    };
    await (mod.register as (o: typeof on) => unknown)(on);
    return entries;
  };

  const message = (e: unknown): string => {
    const s =
      e instanceof Error
        ? e.message
        : typeof e === "string"
          ? e
          : e === undefined
            ? "undefined"
            : JSON.stringify(e);
    return cut(s, MESSAGE_CHARS);
  };

  /** What hook `h` (registered `i`th) sees of `changes`: its own, with text only if it asked. */
  const changesFor = (
    changes: EngineChange[],
    i: number,
    content: boolean,
  ): HookChange[] =>
    changes
      .filter((c) => c.m.includes(i))
      .map((c) => {
        const v: HookChange = { path: c.path, status: c.status };
        if (c.from !== undefined) v.from = c.from;
        if (c.old_oid !== undefined) v.oldOid = c.old_oid;
        if (c.new_oid !== undefined) v.newOid = c.new_oid;
        if (c.size !== undefined) v.size = c.size;
        if (c.commit !== undefined) v.commit = c.commit;
        if (content) {
          if (c.old !== undefined) v.old = c.old;
          if (c.new !== undefined) v.new = c.new;
          if (c.binary === true) v.binary = true;
          if (c.omitted !== undefined) v.omitted = c.omitted;
        } else if (c.omitted === "unreadable" && c.size === undefined)
          v.omitted = c.omitted;
        return v;
      });

  const logger =
    (logs: string[], name: string) =>
    (...parts: unknown[]) => {
      if (logs.length < LOG_LINES)
        logs.push(
          cut(
            `${name}: ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}`,
            LOG_CHARS,
          ),
        );
      else if (logs.length === LOG_LINES)
        logs.push(`… (a run keeps ${LOG_LINES} log lines)`);
    };

  /** What a hook's run comes to when a trial's door stops it. */
  const STOPPED = Symbol("stopped");

  const freeze = <T>(v: T): T => {
    if (v !== null && typeof v === "object") {
      for (const x of Object.values(v)) freeze(x);
      Object.freeze(v);
    }
    return v;
  };

  /** A hook's answer as a verdict: nothing is a pass; `{refuse}` refuses, named for the hook. */
  const verdictOf = (v: unknown, by: string, beneath: Verdict): Verdict => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "object")
      throw new Error(
        "a hook returns nothing (pass), next(e)'s result, or {refuse: message}",
      );
    const r = v as { refuse?: unknown; by?: unknown };
    if (r.refuse === undefined) return null;
    if (typeof r.refuse !== "string" || r.refuse === "")
      throw new Error("{refuse}: the message is a non-empty string");
    // next(e)'s own result handed back unchanged keeps the name of the layer that refused.
    if (beneath !== null && r.refuse === beneath.refuse) return beneath;
    return { refuse: cut(r.refuse, MESSAGE_CHARS), by };
  };

  /** A reaction answers nothing: one that refuses was meant to run before the push, so it's told where. */
  const done = (v: unknown): void => {
    if (typeof v === "object" && v !== null && "refuse" in v)
      throw new Error(
        'too late to refuse: this has already happened. Use on("pre-receive", …) to refuse a push before it goes in',
      );
  };

  /**
   * Run the reactions `hooks` (registered indices), each with what `eventOf` says it sees (null: not
   * its event). Their effects come back as data. `key`: a notice's, when the hook gives none.
   */
  const reactions = async (
    mod: ProgramModule,
    hooks: readonly number[],
    key: string,
    eventOf: (i: number, h: Entry) => Happened | null,
    door: SandboxDoor | undefined,
  ): Promise<SandboxEventResult> => {
    const logs: string[] = [];
    const runs: SandboxEventResult["runs"] = [];
    let entries: Entry[];
    try {
      entries = await collect(mod);
    } catch (e) {
      // repo knows the hooks' names: it fails each with this.
      return { runs, logs, error: `the file threw: ${message(e)}` };
    }
    for (const i of hooks) {
      const h = entries[i];
      const seen = h === undefined ? null : eventOf(i, h);
      if (h === undefined || seen === null) continue;
      const effects: Effect[] = [];
      // A trial's door stops the hook where it would first change something (types.ts DoorAnswer): the
      // hook waits on that call for good, and its run ends with what it had asked for by then.
      let stop: (v: typeof STOPPED) => void = () => undefined;
      const halted = new Promise<typeof STOPPED>((resolve) => {
        stop = resolve;
      });
      let notified = 0;
      const told = new Map<string, number>();
      let comments = 0;
      let starts = 0;
      const text = (v: unknown, what: string, max: number): string => {
        if (typeof v !== "string" || v === "")
          throw new Error(`${what} is a non-empty string`);
        if (v.length > max)
          throw new Error(`${what} is at most ${max} characters`);
        return v;
      };
      const $ = {
        log: logger(logs, h.name),
        /** Tell people something: `$.notify(logins, text, {key?})`. */
        notify(to: unknown, said: unknown, opts?: unknown) {
          const list =
            typeof to === "string" ? [to] : Array.isArray(to) ? to : null;
          if (list === null || list.length === 0)
            throw new Error(
              "$.notify(to, text): to is a login or a list of logins",
            );
          const logins = list.map((l) => text(l, "$.notify: a login", 100));
          notified += logins.length;
          if (notified > CAPS.told)
            throw new Error(
              `$.notify: at most ${CAPS.told} people told a run, over all its notices`,
            );
          for (const l of new Set(logins.map((x) => x.toLowerCase()))) {
            const had = (told.get(l) ?? 0) + 1;
            told.set(l, had);
            if (had > CAPS.each)
              throw new Error(
                `$.notify: at most ${CAPS.each} notices a run to any one person`,
              );
          }
          const o = (opts ?? {}) as { key?: unknown };
          effects.push({
            kind: "notify",
            to: logins,
            text: text(said, "$.notify: the text", CAPS.textChars),
            key:
              o.key === undefined
                ? key
                : text(o.key, "$.notify: key", CAPS.keyChars),
          });
        },
        /** Comment on a pull request or an issue: `$.comment({pull: n} | {issue: n}, body)`. */
        comment(on: unknown, body: unknown) {
          if (++comments > CAPS.comments)
            throw new Error(
              `$.comment: at most ${CAPS.comments} comments a reaction`,
            );
          const o = (on ?? {}) as { pull?: unknown; issue?: unknown };
          const n = o.pull ?? o.issue;
          if (typeof n !== "number" || !Number.isInteger(n) || n < 1)
            throw new Error(
              "$.comment(on, body): on is {pull: n} or {issue: n}",
            );
          effects.push({
            kind: "comment",
            on: o.pull !== undefined ? { pull: n } : { issue: n },
            body: text(body, "$.comment: the body", CAPS.commentChars),
          });
        },
        /**
         * Start the agent the matcher names: `$.start({goal?: <issue number>, message})`. With
         * `start: {assignee}` or `{reviewer}`, `agent` chooses among several the event names.
         */
        start(ask: unknown) {
          if (h.start === null)
            throw new Error(
              `$.start: name the agent in the matcher: on(${JSON.stringify(h.event)}, { start: "owner/agent" }, …)`,
            );
          if (++starts > CAPS.starts)
            throw new Error("$.start: one start a reaction");
          if (typeof ask !== "object" || ask === null)
            throw new Error("$.start({goal?, message}): message is a string");
          const o = ask as {
            goal?: unknown;
            message?: unknown;
            agent?: unknown;
          };
          const { goal } = o;
          if (
            goal !== undefined &&
            (typeof goal !== "number" || !Number.isInteger(goal) || goal < 1)
          )
            throw new Error("$.start: goal is an issue's number");
          // A login matcher's agent is the file's: one named here isn't read.
          const picks = typeof h.start !== "string";
          if (
            picks &&
            o.agent !== undefined &&
            (typeof o.agent !== "string" || !o.agent.includes("/"))
          )
            throw new Error("$.start: agent is an agent's whole login");
          effects.push({
            kind: "start",
            ...(picks && typeof o.agent === "string"
              ? { agent: text(o.agent, "$.start: agent", 200) }
              : {}),
            goal: goal ?? null,
            message: text(o.message, "$.start: the message", CAPS.startChars),
          });
        },
        /**
         * Call where the matcher's `fetch` says: `$.fetch(url, {method?, headers?, body?})`, answered as
         * fetch is. It throws when nothing answered.
         */
        async fetch(to: unknown, init?: unknown): Promise<Response> {
          if (h.fetch === null || door === undefined)
            throw new Error(
              `$.fetch: say where in the matcher: on(${JSON.stringify(h.event)}, { fetch: ["githost", "https"] }, …)`,
            );
          if (typeof to !== "string" && !(to instanceof URL))
            throw new Error("$.fetch(url, init?): url is a string or a URL");
          const o = (init ?? {}) as {
            method?: unknown;
            headers?: unknown;
            body?: unknown;
          };
          if (o.body !== undefined && typeof o.body !== "string")
            throw new Error(
              "$.fetch: the body is a string, as JSON.stringify makes",
            );
          const got = await door.fetch({
            url: String(to),
            method:
              typeof o.method === "string" ? o.method.toUpperCase() : "GET",
            headers: Object.fromEntries(
              new Headers((o.headers ?? {}) as Record<string, string>),
            ),
            ...(o.body === undefined ? {} : { body: o.body }),
          });
          if ("stopped" in got) {
            stop(STOPPED);
            return new Promise<never>(() => undefined);
          }
          if ("error" in got) throw new Error(`$.fetch: ${got.error}`);
          // These have no body, and Response refuses one.
          const empty = [204, 205, 304].includes(got.status);
          return new Response(empty ? null : got.body, {
            status: got.status,
            headers: got.headers,
          });
        },
        // What whoever writes a hook is told `$` is.
      } satisfies Dollar;
      const e = freeze(seen);
      const t = Date.now();
      try {
        // A reaction's function is ($, e): called as one.
        const got: unknown = await Promise.race([
          Reflect.apply(h.fn, undefined, [$, e]),
          halted,
        ]);
        if (got !== STOPPED) done(got);
        runs.push({
          hook: h.name,
          outcome: got === STOPPED ? "stopped" : "pass",
          message: null,
          ms: Date.now() - t,
          effects,
        });
      } catch (err) {
        // A reaction that throws does nothing (effects are all or none), unless its .catch
        // handler answers, with what that handler asks for.
        effects.length = 0;
        notified = 0;
        told.clear();
        comments = 0;
        starts = 0;
        let outcome: Outcome = "threw";
        let said: string | null = `threw: ${message(err)}`;
        if (h.onError !== null)
          try {
            const got: unknown = await Promise.race([
              Reflect.apply(h.onError, undefined, [err, $, e]),
              halted,
            ]);
            if (got !== STOPPED) done(got);
            outcome = got === STOPPED ? "stopped" : "pass";
            said = null;
          } catch (err2) {
            effects.length = 0;
            said = `threw: ${message(err2)}`;
          }
        runs.push({
          hook: h.name,
          outcome,
          message: said,
          ms: Date.now() - t,
          effects: outcome === "threw" ? [] : effects,
        });
      }
    }
    return { runs, logs };
  };

  return {
    async register(mod) {
      try {
        const entries = await collect(mod);
        return {
          hooks: entries.map((e) => ({
            name: e.name,
            event: e.event,
            ref: e.ref,
            paths: e.paths,
            content: e.content,
            partial: e.partial,
            work: e.work,
            catches: e.onError !== null,
            from: e.from,
            ...(e.start === null ? {} : { start: e.start }),
            ...(e.schedule === null ? {} : { schedule: e.schedule }),
            ...(e.fetch === null ? {} : { fetch: e.fetch }),
          })),
          ...(mod.permissions === undefined
            ? {}
            : { permissions: mod.permissions }),
        };
      } catch (e) {
        return { error: message(e) };
      }
    },

    async preReceive(mod, input) {
      let entries: Entry[];
      try {
        entries = await collect(mod);
      } catch (e) {
        const err = `the file threw: ${message(e)}`;
        return input.refs.map((r) => ({
          ref: r.ref,
          verdict: { refuse: err, by: "" },
          runs: [],
          logs: [],
        }));
      }
      const out: SandboxRefResult[] = [];
      for (const r of input.refs) {
        const logs: string[] = [];
        const runs: {
          hook: string;
          outcome: Outcome;
          message: string | null;
          ms: number;
        }[] = [];
        const layers = r.hooks
          .map((i) => ({ i, h: entries[i] }))
          .filter((x): x is { i: number; h: Entry } => x.h !== undefined);
        const view = (i: number, h: Entry): PreReceiveEvent =>
          freeze({
            event: "pre-receive",
            ref: r.ref,
            old: r.old,
            new: r.new,
            pusher: { ...input.pusher },
            truncated: r.cut.includes(i),
            changes: changesFor(r.changes, i, h.content),
          });
        // Layer k's `next` runs layer k-1; beneath the first, a pass.
        const reached = new Set<number>();
        const call = async (k: number): Promise<Verdict> => {
          const layer = layers[k];
          if (layer === undefined) return null;
          reached.add(k);
          const { i, h } = layer;
          const $ = { log: logger(logs, h.name) };
          const e = view(i, h);
          let beneath: Verdict = null;
          const pending: { below: Promise<Verdict> | null } = { below: null };
          // Round 1: observe and refuse. The layers beneath see the push as it came (a rewrite
          // through next(e) comes later, design.md), so next's argument is accepted and unused.
          const next: Next = () => {
            pending.below ??= call(k - 1).then((v) => (beneath = v));
            return pending.below;
          };
          const t = Date.now();
          let v: Verdict;
          let outcome: Outcome;
          try {
            v = verdictOf(await h.fn($, e, next), h.name, beneath);
            outcome = v === null ? "pass" : "refuse";
          } catch (err) {
            if (h.onError !== null) {
              try {
                v = verdictOf(
                  await h.onError(err, $, e, next),
                  h.name,
                  beneath,
                );
                outcome = v === null ? "pass" : "refuse";
              } catch (err2) {
                v = { refuse: `threw: ${message(err2)}`, by: h.name };
                outcome = "threw";
              }
            } else {
              v = { refuse: `threw: ${message(err)}`, by: h.name };
              outcome = "threw";
            }
          }
          if (pending.below !== null) await pending.below;
          runs.push({
            hook: h.name,
            outcome,
            message: v?.refuse ?? null,
            ms: Date.now() - t,
          });
          return v;
        };
        const verdict = await call(layers.length - 1);
        for (const [k, { h }] of layers.entries())
          if (!reached.has(k))
            runs.push({
              hook: h.name,
              outcome: "not-reached",
              message: "a hook above it answered without next()",
              ms: 0,
            });
        out.push({ ref: r.ref, verdict, runs, logs });
      }
      return out;
    },

    async event(mod, input, door) {
      const { changes, work } = input;
      const seen = (i: number, h: Entry): Happened | null =>
        h.event !== input.event.split(".")[0] && h.event !== input.event
          ? null
          : {
              // Each hook gets its own copy: freezing one must not reach the next.
              ...structuredClone(input.payload),
              ...structuredClone(input.each?.[String(i)] ?? {}),
              ...(changes === undefined
                ? {}
                : {
                    changes: changesFor(changes, i, h.content),
                    truncated: input.cut?.includes(i) === true,
                  }),
              ...(h.work && work !== undefined
                ? {
                    work: work[i]?.work ?? [],
                    work_truncated: work[i]?.truncated ?? false,
                  }
                : {}),
              event: input.event,
            };
      return reactions(mod, input.hooks, input.key, seen, door);
    },
  };
}

export const RUNTIME_SOURCE = sandboxRuntime.toString();

/** Said of a file that an earlier call was stopped loading, whose error is lost. */
const STOPPED_LOADING =
  "stopped before it had loaded, most likely for the CPU it used";

/**
 * The Dynamic Worker's main module: the runtime, then a fetch handler over the mod's file with three
 * JSON routes, POST /register, /pre-receive and /event (JSON,
 * not RPC, between the hooks Worker and what it loads). Each answers the runtime's result as JSON; the
 * runtime never throws across it (a hook's throw is a run), so a non-2xx is the module failing.
 *
 * `Calls`, for a hook that may call out, is called by RPC, since only RPC carries the door in. It takes
 * and answers JSON all the same, so data is all that comes back.
 *
 * `__name`: esbuild's keepNames helper, which wrangler's bundle references inside functions; the
 * shipped source has no module around it to define it. the mod's file is imported on the first call,
 * not as the isolate starts: its top level then runs inside a call, under the Loader's cpuMs,
 * rather than in a startup the docs don't say is capped. A top level that throws is the file throwing, said as
 * the runtime says it. One stopped for its CPU before it had loaded is null to every later call into the same
 * isolate, which would tell a pusher "the file: null" (githost/program#335).
 */
const MAIN_SOURCE = `import { WorkerEntrypoint } from "cloudflare:workers";
const __name = (f) => f;
const runtime = (${RUNTIME_SOURCE})(${JSON.stringify(EVENTS)});
const threw = (e) => ({ register() { throw e ?? new Error(${JSON.stringify(STOPPED_LOADING)}); } });
const load = () => import("./register.js").catch(threw);
export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const mod = await load();
    if (path === "/register") return Response.json(await runtime.register(mod));
    if (path === "/pre-receive") return Response.json(await runtime.preReceive(mod, await request.json()));
    if (path === "/event") return Response.json(await runtime.event(mod, await request.json()));
    return new Response(null, { status: 404 });
  },
};
export class Calls extends WorkerEntrypoint {
  async event(input, door) {
    return JSON.stringify(await runtime.event(await load(), JSON.parse(input), door));
  }
}
`;

/**
 * A short, stable fingerprint of everything the hooks Worker loads beside a mod's file: part of
 * every Loader id, so a new runtime, or a new way of calling it, gets new isolates.
 */
export const RUNTIME_VERSION = (() => {
  let h = 0x811c9dc5;
  for (let i = 0; i < MAIN_SOURCE.length; i++)
    h = Math.imul(h ^ MAIN_SOURCE.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
})();

/** The Dynamic Worker's main module. */
export function mainModule(): string {
  return MAIN_SOURCE;
}

/**
 * A Dynamic Worker's modules that register several mods: each beside a runtime of its own, asked in turn, their
 * answers in a list. Only for registering. They share an isolate, so one could change what another registers, as
 * whoever lands them together could anyway.
 */
export function togetherModules(
  codes: readonly string[],
): Record<string, string> {
  const at = codes.map((_, i) => `m${String(i)}`);
  return {
    "main.js": `${at.map((m) => `import ${m} from "./${m}/main.js";`).join("\n")}
export default {
  async fetch(request) {
    const out = [];
    for (const m of [${at.join(", ")}])
      out.push(await (await m.fetch(new Request(request.url, { method: "POST" }))).json());
    return Response.json(out);
  },
};
`,
    ...Object.fromEntries(
      codes.flatMap((code, i) => [
        [`m${String(i)}/main.js`, MAIN_SOURCE],
        [`m${String(i)}/register.js`, code],
      ]),
    ),
  };
}

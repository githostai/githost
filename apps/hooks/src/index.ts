// The hooks Worker: a repository's hooks,
// run in the Worker Loader's sandbox, in a Worker that holds no secret and no storage. repo calls it by
// service binding, which is the only way in: it has no public route, and nothing it holds needs a
// claim to guard it.
//
// Four JSON routes: POST /event and /call run one mod; /register and /pre-receive run each of a push's, at once,
// each in a sandbox of its own. /call runs one
// hook that may call githost's API, through a door made for that run (door.ts), for as long as
// CALLS_WALL_MS; what else is said here holds for it too. Each loads the
// mod's file beside the runtime (sandbox.ts) with no network and no bindings, under
// HOOK_LIMITS, raced against HOOKS_WALL_MS, and answers what the runtime said, unchecked: repo
// checks it. A call that didn't run answers why (hooks off, timed out, threw), never a 5xx.
import type {
  ExportedHandler,
  Fetcher,
  WorkerLoader,
  WorkerStub,
} from "@cloudflare/workers-types";
import { RpcTarget } from "cloudflare:workers";
import {
  CALLS_LIMITS,
  CALLS_WALL_MS,
  HOOK_LIMITS,
  HOOKS_WALL_MS,
  ROUTES,
  type HooksAnswer,
  type HooksBundle,
  type ModSecret,
} from "./contract.ts";
import { openDoor, type Door } from "./door.ts";
import type { HooksEnv } from "./env.ts";
import { inTurn } from "./in-turn.ts";
import { saidOf } from "./failure.ts";
import { mainModule, RUNTIME_VERSION, togetherModules } from "./sandbox.ts";
import {
  isFetchTarget,
  isModFile,
  JUDGES_MAX,
  MODS_MAX,
  type DoorAnswer,
  type FetchTarget,
} from "./types.ts";

/** The date hook isolates run at (config/worker-config.ts COMPATIBILITY_DATE). */
const COMPATIBILITY_DATE = "2026-12-01";

class TimedOut extends Error {}

/** `b`'s isolate, warm or loaded: no network, no bindings. Each call into it sets its own limits. */
const isolate = (loader: WorkerLoader, b: HooksBundle): WorkerStub =>
  loader.get(`${b.key}:${b.file}:${b.bundle}:${RUNTIME_VERSION}`, () =>
    Promise.resolve(
      confined({ "main.js": mainModule(), "register.js": b.code }),
    ),
  );

/** What an isolate of `modules` is loaded as: nothing to reach, and the most any call into it gets. */
const confined = (modules: Record<string, string>) => ({
  compatibilityDate: COMPATIBILITY_DATE,
  mainModule: "main.js",
  modules,
  globalOutbound: null,
  env: {},
  // getEntrypoint can only lower them.
  limits: CALLS_LIMITS,
});

/** What `run`, allowed `cpuMs` of CPU, came to, raced against `wallMs`. */
async function timed(
  run: (signal: AbortSignal) => Promise<unknown>,
  wallMs: number,
  cpuMs: number,
): Promise<HooksAnswer> {
  const t = Date.now();
  // One that ran out of time is let go of, or it would keep its place among AT_ONCE.
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run(late.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TimedOut("timed out"));
          late.abort();
        }, wallMs);
      }),
    ]);
    return { ran: true, result, ms: Date.now() - t };
  } catch (e) {
    const timedOut = e instanceof TimedOut;
    return {
      ran: false,
      why: timedOut ? "timeout" : "threw",
      message: timedOut
        ? `timed out after ${wallMs / 1000} s`
        : saidOf(e, cpuMs),
      ms: Date.now() - t,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One call to `b`'s isolate, at `path` with `input` as its JSON body, under HOOK_LIMITS and HOOKS_WALL_MS. */
function call(
  worker: WorkerStub,
  path: string,
  input: unknown,
  limits: {
    readonly cpuMs: number;
    readonly subRequests: number;
  } = HOOK_LIMITS,
): Promise<HooksAnswer> {
  const entry = worker.getEntrypoint(undefined, { limits });
  return timed(
    async (signal) => {
      const res = await entry.fetch(`https://hook${path}`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input ?? null),
      });
      if (!res.ok) throw new Error(`the runtime answered ${res.status}`);
      return res.json();
    },
    HOOKS_WALL_MS,
    limits.cpuMs,
  );
}

/**
 * Register `mods`: each in its own isolate, or, past JUDGES_MAX, spread over that many, so that a landing nobody can
 * split (a repository from a template, another default branch) registers whatever it holds.
 */
async function registerAll(
  loader: WorkerLoader,
  mods: readonly HooksBundle[],
): Promise<HooksAnswer[]> {
  if (mods.length <= JUDGES_MAX)
    return inTurn(mods, (b) => call(isolate(loader, b), ROUTES.register, null));
  const each = Math.ceil(mods.length / JUDGES_MAX);
  const groups: HooksBundle[][] = [];
  for (let i = 0; i < mods.length; i += each)
    groups.push(mods.slice(i, i + each));
  const answers = await inTurn(groups, async (group) => {
    const a = await call(
      loader.load(confined(togetherModules(group.map((b) => b.code)))),
      ROUTES.register,
      null,
      { ...HOOK_LIMITS, cpuMs: HOOK_LIMITS.cpuMs * group.length },
    );
    // Its answers are the mods', so it says how many: a list of another length answers for none.
    if (!a.ran) return group.map(() => a);
    const list = Array.isArray(a.result) ? (a.result as unknown[]) : [];
    return group.map((_, i): HooksAnswer =>
      list.length === group.length
        ? { ran: true, result: list[i], ms: a.ms }
        : {
            ran: false,
            why: "threw",
            message: "couldn't be registered",
            ms: a.ms,
          },
    );
  });
  return answers.flat();
}

/** The door as the isolate is handed it: `fetch` and nothing else, the rest being private to this side. */
class RunDoor extends RpcTarget {
  readonly #door: Door;
  constructor(door: Door) {
    super();
    this.#door = door;
  }
  fetch(ask: unknown): Promise<DoorAnswer> {
    return this.#door.fetch(ask);
  }
}

/** The runtime's `Calls` entrypoint (sandbox.ts). */
interface Calls {
  event(input: string, door: RunDoor): Promise<unknown>;
}

/** Run one hook that may call out, through a door shut as soon as it has answered or run out of time. */
async function callOut(
  env: HooksEnv,
  api: Fetcher,
  b: HooksBundle,
  input: unknown,
  seal: string,
  to: readonly FetchTarget[],
  secrets: readonly ModSecret[],
  trial: boolean,
): Promise<HooksAnswer> {
  const door = openDoor({
    api,
    outside: { fetch: (req) => fetch(req) },
    origin: env.PUBLIC_ORIGIN,
    seal,
    to,
    secrets,
    trial,
  });
  // The Loader types an entrypoint by its class, which is source here: this is its one method.
  const calls: unknown = isolate(env.HookLoader, b).getEntrypoint("Calls");
  try {
    const answer = await timed(
      async () => {
        const said = await (calls as Calls).event(
          JSON.stringify(input ?? null),
          new RunDoor(door),
        );
        if (typeof said !== "string")
          throw new Error("the runtime answered no JSON");
        return JSON.parse(said) as unknown;
      },
      CALLS_WALL_MS,
      CALLS_LIMITS.cpuMs,
    );
    return trial ? { ...answer, calls: door.calls() } : answer;
  } finally {
    door.shut();
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isModSecret = (v: unknown): v is ModSecret =>
  isObject(v) &&
  typeof v.name === "string" &&
  typeof v.value === "string" &&
  Array.isArray(v.origins) &&
  v.origins.every((o) => typeof o === "string");

/** The request's bundle, or why it isn't one. */
function bundleOf(body: unknown): HooksBundle | string {
  if (!isObject(body)) return "the body isn't a JSON object";
  // Before a repository had several, its one mod came without a name: repo's objects answer from that code for some
  // minutes after this Worker is new (githost#573). Goes in the next deploy, with one mod alone in /register and /pre-receive.
  const { key, file = "register.ts", bundle, code } = body;
  if (typeof key !== "string" || key === "") return "key: a string";
  if (typeof file !== "string" || !isModFile(file)) return "file: a mod's name";
  if (typeof bundle !== "string" || bundle === "") return "bundle: a string";
  if (typeof code !== "string") return "code: a string";
  return { key, file, bundle, code };
}

/** Several mods' bundles, each with its input, or why they aren't. */
function bundlesOf(
  body: unknown,
  most: number,
): { readonly b: HooksBundle; readonly input: unknown }[] | string {
  if (!isObject(body)) return "the body isn't a JSON object";
  const { key, mods } = body;
  if (!Array.isArray(mods) || mods.length > most)
    return `mods: a list of at most ${String(most)}`;
  const out: { b: HooksBundle; input: unknown }[] = [];
  for (const m of mods as unknown[]) {
    const b = bundleOf(isObject(m) ? { ...m, key } : m);
    if (typeof b === "string") return b;
    out.push({ b, input: isObject(m) ? m.input : undefined });
  }
  return out;
}

export async function handle(req: Request, env: HooksEnv): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (
    path !== ROUTES.register &&
    path !== ROUTES.preReceive &&
    path !== ROUTES.event &&
    path !== ROUTES.call
  )
    return json({ message: "not found" }, 404);
  if (req.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ message: "the body isn't JSON" }, 400);
  }
  const registers = path === ROUTES.register;
  if (
    (registers || path === ROUTES.preReceive) &&
    !(isObject(body) && "bundle" in body)
  ) {
    const mods = bundlesOf(body, registers ? MODS_MAX : JUDGES_MAX);
    if (typeof mods === "string") return json({ message: mods }, 400);
    const loader = env.HookLoader;
    return json(
      registers
        ? await registerAll(
            loader,
            mods.map(({ b }) => b),
          )
        : await inTurn(mods, ({ b, input }) =>
            call(isolate(loader, b), path, input),
          ),
    );
  }
  const b = bundleOf(body);
  if (typeof b === "string") return json({ message: b }, 400);
  // The runtime checks its input's shape itself, and repo checks what comes back: passed as given.
  const input = isObject(body) ? body.input : undefined;
  if (path !== ROUTES.call)
    return json(await call(isolate(env.HookLoader, b), path, input));
  const seal = isObject(body) ? body.seal : undefined;
  if (typeof seal !== "string" || seal === "")
    return json({ message: "seal: a string" }, 400);
  const to = isObject(body) ? body.to : undefined;
  if (!Array.isArray(to) || !to.every(isFetchTarget))
    return json({ message: 'to: a list of "githost" and "https"' }, 400);
  const secrets = isObject(body) ? body.secrets : undefined;
  if (!Array.isArray(secrets) || !secrets.every(isModSecret))
    return json({ message: "secrets: a list of {name, value, origins}" }, 400);
  // Not bound yet: tried again, as anything githost couldn't do is.
  if (env.ApiService === undefined)
    return json({ message: "api isn't bound yet" }, 503);
  const trial = isObject(body) && body.trial === true;
  return json(
    await callOut(env, env.ApiService, b, input, seal, to, secrets, trial),
  );
}

export default {
  fetch: (req, env) => handle(req, env),
} satisfies ExportedHandler<HooksEnv>;

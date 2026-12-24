// The Worker's bindings for one request, each call through them timed into the page's budget
// (Budget.timed): a Durable Object's or a service's answer, named by its binding and path. The
// page's Server-Timing header then says which calls it waited on (middleware.ts), so a page someone
// finds slow can be read in their own browser's devtools, signed in as them.
//
// A page being opened also gives up on a call that hasn't begun its answer in time (githost#787): `within`.
// What it gave up on is given only AGAIN_MS from then on, and once that passes too, it isn't asked again: each further
// call there would wait as long. One slow read isn't silence, as a repository's templates are read by the engine while
// its labels are its own, so it gets that second chance, and is trusted again once it answers. A form's post isn't
// cut short, since what it asked for may have been done, but for one that can be sent again safely (lib/sent.ts).

import type { Env } from "../../cloudflare";
import type { Budget } from "../budget";

/** The bindings whose calls are timed: Durable Object namespaces, and services called by fetch. */
const NAMESPACES = [
  "AccountDomain",
  "RepoDomain",
  "TenantDomain",
  "InboxDomain",
  "RunnerQueueDomain",
  "ProjectDomain",
] as const;
const FETCHERS = ["AuthService", "RepoService"] as const;

type Namespace = (typeof NAMESPACES)[number];
type Fetching = (typeof FETCHERS)[number];

const isNamespace = (k: string | symbol): k is Namespace =>
  NAMESPACES.some((n) => n === k);
const isFetching = (k: string | symbol): k is Fetching =>
  FETCHERS.some((n) => n === k);

/** A call's path, without its query (which may carry what a person typed). */
function pathOf(input: unknown): string {
  const url =
    typeof input === "string"
      ? input
      : input instanceof Request
        ? input.url
        : String(input);
  try {
    return new URL(url, "http://x").pathname;
  } catch {
    return "?";
  }
}

interface Fetches {
  fetch(input: never, init?: never): Promise<unknown>;
}

/** How long the call to a path may take to begin its answer, in ms. */
type Within = (path: string) => number;

/** How long an object that was given up on once has to answer the next call: one that's there does in a few ms. */
export const AGAIN_MS = 1_000;

/** How long a call may take, and what this page has given up on: once, or for good. */
interface Patience {
  readonly within: Within;
  readonly slow: Set<string>;
  readonly gone: Set<string>;
}

/** An answer that came after its page gave up on it: let go of, so nothing goes on sending it. */
function letGo(late: unknown): void {
  if (late instanceof Response) late.body?.cancel().catch(() => undefined);
}

/**
 * `call`'s answer, or a throw once it hasn't begun in time; `who` then has AGAIN_MS for the next. Null `who` is a
 * service, which answers for many objects: one of them silent says nothing of the others.
 */
async function answered<T>(
  call: () => Promise<T>,
  who: string | null,
  path: string,
  patience: Patience,
): Promise<T> {
  const { slow, gone } = patience;
  const again = who !== null && slow.has(who);
  const within = again
    ? Math.min(patience.within(path), AGAIN_MS)
    : patience.within(path);
  if (who !== null && gone.has(who))
    throw new Error("didn't answer this page before");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const asked = call();
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (who !== null) (again ? gone : slow).add(who);
      asked.then(letGo, () => undefined);
      reject(new Error(`no answer within ${String(within)} ms`));
    }, within);
  });
  try {
    const answer = await Promise.race([asked, late]);
    if (again) slow.delete(who);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `target`'s fetch, timed under `name`, and given up on as `patience` says; everything else as it is.
 * `who` is the object asked, which `name` (a kind of object) doesn't say; null for a service.
 */
function timedFetch<T extends Fetches>(
  target: T,
  name: string,
  who: string | null,
  budget: Budget | null,
  patience: Patience | null,
): T {
  return new Proxy(target, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key);
      if (key !== "fetch" || typeof v !== "function") return v;
      return async (...args: unknown[]): Promise<unknown> => {
        const asked = Date.now();
        try {
          const call = () => Reflect.apply(v, t, args) as Promise<unknown>;
          return patience === null
            ? await call()
            : await answered(call, who, pathOf(args[0]), patience);
        } finally {
          budget?.timed(
            `${name} ${pathOf(args[0])}`,
            Date.now() - asked,
            asked,
          );
        }
      };
    },
  });
}

/** The bindings timedEnv wraps, as far as it reads them: any of them, and anything else. */
type Timeable = Partial<Pick<Env, Namespace | Fetching>>;

/**
 * `env` with its Durable Objects' and services' calls timed into `budget`, each given as long as
 * `within` says to begin its answer; null waits as long as Cloudflare does. Null `budget`: whoever asks times it.
 */
export function timedEnv<E extends Timeable>(
  env: E,
  budget: Budget | null,
  within: Within | null,
): E {
  const patience =
    within === null
      ? null
      : { within, slow: new Set<string>(), gone: new Set<string>() };
  return new Proxy(env, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key);
      if (isFetching(key)) {
        const f = t[key];
        return f === undefined ? f : timedFetch(f, key, null, budget, patience);
      }
      if (isNamespace(key)) {
        const ns = t[key];
        return ns === undefined
          ? ns
          : {
              getByName: (name: string) =>
                timedFetch(
                  ns.getByName(name),
                  key,
                  `${key} ${name}`,
                  budget,
                  patience,
                ),
            };
      }
      return v;
    },
  });
}

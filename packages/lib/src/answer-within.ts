// How long a front waits for a Durable Object or a service to begin its answer (githost#787). Now and then the
// storage under one object is silent for a few minutes, and a caller left waiting learns nothing. Only a
// read is given up on: anything else may have been done, so its caller waits as long as Cloudflare does.
// An upgrade is a channel, which is meant to stay open.

/** What a call needs of a stub: its fetch, whatever the types of the binding. */
interface Stub {
  fetch(input: string, init?: object): Promise<unknown>;
}

/** An object's read of a record: of 28,000 a page made on githost.ai, one took over 3 s (4.1 s). */
const OBJECT_WITHIN_MS = 8_000;
/** A service's, which may wait on a Container for code: a commit has taken 20 s, and come. */
const SERVICE_WITHIN_MS = 30_000;

/** The objects waited on so. A runner's queue, a session or a limit has its own ways to wait. */
const OBJECTS: ReadonlySet<string> = new Set([
  "AccountDomain",
  "InboxDomain",
  "ProjectDomain",
  "RepoDomain",
  "TenantDomain",
]);
const SERVICES: ReadonlySet<string> = new Set(["RepoService"]);

const isObject = (v: unknown): v is object =>
  typeof v === "object" && v !== null;

/** Whether a call only reads, and isn't a channel being opened. */
function isRead(init: unknown): boolean {
  if (!isObject(init)) return true;
  const method: unknown = Reflect.get(init, "method");
  if (method !== undefined && method !== "GET" && method !== "HEAD")
    return false;
  const headers: unknown = Reflect.get(init, "headers");
  return !(
    isObject(headers) && Object.keys(headers).some((h) => /^upgrade$/i.test(h))
  );
}

/** An answer that came after it was given up on: let go of, so nothing goes on sending it. */
function letGo(late: unknown): void {
  if (late instanceof Response) late.body?.cancel().catch(() => undefined);
}

/** `asked`'s answer, or a throw once `ms` have passed without one beginning. */
async function within<T>(
  asked: Promise<T>,
  ms: number,
  gaveUp: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      asked.then(letGo, () => undefined);
      gaveUp();
      reject(new Error(`no answer within ${String(ms)} ms`));
    }, ms);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** `stub`, its reads given `ms`; one given up on is noted in `gone`, and not waited for again. */
function patient(
  stub: Stub,
  ms: number,
  who: string | null,
  gone: Set<string>,
  reads: (input: string, init: unknown) => boolean = (_, init) => isRead(init),
) {
  return new Proxy(stub, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key);
      if (key !== "fetch" || typeof v !== "function") return v;
      return async (input: string, init?: object): Promise<unknown> => {
        const call = () =>
          Reflect.apply(v, t, [input, init]) as Promise<unknown>;
        if (!reads(input, init)) return await call();
        if (who !== null && gone.has(who))
          throw new Error("didn't answer this request before");
        return await within(call(), ms, () => {
          if (who !== null) gone.add(who);
        });
      };
    },
  });
}

/** `env` for one request, its objects' and services' reads given only so long to begin an answer. */
function answeringWithin<E extends object>(
  env: E,
  objectMs = OBJECT_WITHIN_MS,
  serviceMs = SERVICE_WITHIN_MS,
): E {
  const gone = new Set<string>();
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(env));
  for (const [key, value] of Object.entries(env) as [string, unknown][]) {
    if (!isObject(value)) continue;
    if (SERVICES.has(key))
      out[key] = patient(value as Stub, serviceMs, null, gone);
    if (OBJECTS.has(key))
      out[key] = {
        getByName: (name: string) =>
          patient(
            (value as { getByName(name: string): Stub }).getByName(name),
            objectMs,
            key + " " + name,
            gone,
          ),
      };
  }
  return out as E;
}

/** `service`, its calls to `path` given `ms`: a read that's sent as a POST, such as git's of the refs. */
function answeringAt<S extends Stub>(
  service: S,
  path: string,
  ms = SERVICE_WITHIN_MS,
): S {
  return patient(
    service,
    ms,
    null,
    new Set(),
    (input) => new URL(input).pathname === path,
  ) as S;
}

export { answeringAt, answeringWithin, OBJECT_WITHIN_MS, SERVICE_WITHIN_MS };

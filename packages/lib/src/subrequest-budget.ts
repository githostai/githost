// A front's subrequest budget (api's and mcp's), enforced at run time in every mode (main's
// budget.ts and index.ts:613):
// each request runs on bindings that count every call that leaves the Worker, and the call that
// would pass the budget throws instead of being made. Production enforces Cloudflare's own limit, if not always at once;
// local development and the tests don't, so without this an undercounted path would pass every
// test and fail only in production. The route table (routes.ts) declares each route's bound and
// its tests hold each route to it; this holds every request, whatever path it takes, to the most
// any route declares.
//
// What counts, as Cloudflare counts it: a Durable Object stub's fetch and RPC calls, a service
// binding's fetch and RPC calls, a D1 statement or batch, and a rate limiter's call. What doesn't:
// naming an object (getByName, idFromName), preparing or binding a statement, opening a D1 session.
// Strings and other values pass through unchanged.

/** The call that would pass the budget: a design error, never a failure of the call itself. */
class SubrequestBudgetExceeded extends Error {
  readonly used: number;
  readonly limit: number;
  readonly what: string;
  constructor(used: number, limit: number, what: string) {
    super(
      `subrequest budget exceeded: ${what} would be subrequest ${String(used)} of ${String(limit)}`,
    );
    this.name = "SubrequestBudgetExceeded";
    this.used = used;
    this.limit = limit;
    this.what = what;
  }
}

/** One request's count and its limit; past the limit, spend throws. */
class Budget {
  used = 0;
  readonly limit: number;
  /** Each binding's share of `used`, by its name in env: what a log line says the request cost. */
  readonly byBinding = new Map<string, number>();
  constructor(limit: number) {
    this.limit = limit;
  }
  spend(what: string): void {
    this.used++;
    const binding = what.split(".", 1)[0] ?? what;
    this.byBinding.set(binding, (this.byBinding.get(binding) ?? 0) + 1);
    if (this.used > this.limit)
      throw new SubrequestBudgetExceeded(this.used, this.limit, what);
  }
  /** What was spent, by binding, for a log line: a Durable Object namespace, D1, or a service. */
  spent(): Record<string, number> {
    return Object.fromEntries(this.byBinding);
  }
}

/**
 * Which methods of a binding make no subrequest but open an object whose calls do (each opened
 * object counted in turn, by its own kind): a namespace names a stub, D1 prepares a statement and
 * opens a session, a statement binds its parameters. Every other method of every kind spends one.
 */
type Kind = "namespace" | "d1" | "statement" | "calls";
const OPENS: Readonly<Record<Kind, Readonly<Record<string, Kind>>>> = {
  namespace: { get: "calls", getByName: "calls" },
  d1: { prepare: "statement", withSession: "d1" },
  statement: { bind: "statement" },
  calls: {},
};
/** Methods that make no subrequest and answer plain values (a Durable Object's id, a bookmark). */
const LOCAL: ReadonlySet<string> = new Set([
  "idFromName",
  "idFromString",
  "newUniqueId",
  "jurisdiction",
  "getBookmark",
  "toString",
  "toJSON",
  "valueOf",
]);

/** A binding's kind, by its shape: a namespace names objects, D1 prepares statements. */
function kindOf(target: object): Kind {
  if ("idFromName" in target || "getByName" in target) return "namespace";
  if ("prepare" in target && "batch" in target) return "d1";
  return "calls";
}

/** Each counting proxy's binding object: a proxy handed back to the runtime goes as itself. */
const targets = new WeakMap<object, object>();

/**
 * A call's arguments with every counting proxy, alone or in a list (D1's batch of statements),
 * replaced by its binding object, so the runtime's own code never meets a proxy.
 */
function unwrapped(args: readonly unknown[]): unknown[] {
  const one = (v: unknown): unknown =>
    typeof v === "object" && v !== null ? (targets.get(v) ?? v) : v;
  return args.map((a) => (Array.isArray(a) ? a.map(one) : one(a)));
}

/** `target`, whose every call that leaves the Worker spends one of `budget`'s, `name` its label. */
function counted<T extends object>(
  target: T,
  budget: Budget,
  name: string,
  kind: Kind,
): T {
  const proxy = new Proxy(target, {
    get(t, prop) {
      const value: unknown = Reflect.get(t, prop, t);
      if (typeof value !== "function" || typeof prop === "symbol") return value;
      const fn = value as (...args: unknown[]) => unknown;
      // Every call goes through Reflect.apply, never fn.apply or fn.bind: on an RPC stub (a Durable
      // Object's or an entrypoint's own methods) any property of a method is another remote name,
      // so `fn.apply` would ask the object for a method called "apply".
      const call = (args: unknown[]): unknown => Reflect.apply(fn, t, args);
      // A thenable check (`await` of the binding itself) is no call.
      if (LOCAL.has(prop) || prop === "then")
        return (...args: unknown[]): unknown => call(args);
      const opens = OPENS[kind][prop];
      if (opens !== undefined)
        return (...args: unknown[]): unknown => {
          const opened = call(unwrapped(args));
          return typeof opened === "object" && opened !== null
            ? counted(opened, budget, name + "." + prop, opens)
            : opened;
        };
      return (...args: unknown[]): unknown => {
        budget.spend(name + "." + prop);
        return call(unwrapped(args));
      };
    },
  });
  targets.set(proxy, target);
  return proxy;
}

/** `env` with every binding object counted against `budget`; its strings pass through. */
function budgeted<E extends object>(env: E, budget: Budget): E {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(env) as [string, unknown][])
    out[key] =
      typeof value === "object" && value !== null
        ? counted(value, budget, key, kindOf(value))
        : value;
  return out as E;
}

export { Budget, SubrequestBudgetExceeded, budgeted };

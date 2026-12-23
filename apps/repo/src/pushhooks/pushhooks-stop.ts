// Where a trial's writes stop (githost#880): a hook being tried asks githost's API for a change as a
// run does, and the repository changes nothing.
//
// Twice, each enough by itself. can() answers what the mod may do, in the words a run would hear, and where
// that's yes it stops there (can.ts canModCall). And the request's context (`stopping`) can't write: a
// transaction throws before it begins, and so does a statement outside one that isn't a read. So a route
// opened to mods that forgets to ask can(), or writes before it does, still changes nothing.
// mod-call.test.ts asks every route open to mods as a trial and compares the tables.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";

/** What a trial's hook would have been let do: the whole message, which a trial's report looks for. */
const STOPPED = "allowed, and not done: this is a trial";

/** End a trial's request where it would have changed something. */
function stopHere(): never {
  throw new HttpError({ status: 409, type: "trial", message: STOPPED });
}

/** A statement that only reads, as ours are written: one that starts SELECT, or WITH and names no write. */
const reads = (query: string): boolean =>
  /^\s*SELECT\b/i.test(query) ||
  (/^\s*WITH\b/i.test(query) &&
    !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(query));

/** `target` with `own` in place of its properties of those names; its methods run on it, as natives need. */
function over<T extends object>(target: T, own: Partial<T>): T {
  return new Proxy(target, {
    get(t, prop) {
      if (Object.hasOwn(own, prop)) return Reflect.get(own, prop);
      const value: unknown = Reflect.get(t, prop, t);
      return typeof value === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(value, t, args)
        : value;
    },
    set: stopHere,
  });
}

/** `context` for a trial's request that isn't a read: nothing it's handed can write here. */
function stopping(context: Repo.Context): Repo.Context {
  const { sql, storage } = context;
  const exec: SqlStorage["exec"] = (query, ...bindings: unknown[]) =>
    reads(query) ? sql.exec(query, ...bindings) : stopHere();
  const readOnly = over<SqlStorage>(sql, { exec });
  const refuse = {
    transactionSync: stopHere,
    transaction: stopHere,
    put: stopHere,
    delete: stopHere,
    deleteAll: stopHere,
    setAlarm: stopHere,
    deleteAlarm: stopHere,
    sql: readOnly,
  } satisfies Partial<DurableObjectStorage>;
  return over<Repo.Context>(context, {
    sql: readOnly,
    storage: over<DurableObjectStorage>(storage, refuse),
    trial: true,
  });
}

export { STOPPED, stopHere, stopping };

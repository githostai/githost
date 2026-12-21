// A mod's run calling githost's API while it runs (docs/contributing/mods.md, "Calling out"): counting
// each call before it goes on, and the line its words carry. What it may do is can()'s: it reads the
// run's row and the register.ts on the default branch, at every call.
import type { Mod } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";
import { decidingClaims } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as TokenRate from "../repo/token-rate.ts";
import * as CallsSql from "./pushhooks-calls-sql.ts";

/** What one hook's calls may use: what a CI job's token may. */
const HOOK_CALL_LIMITS = {
  perHour: 1000,
  writesPerMinute: 80,
  writesPerHour: 500,
} as const satisfies TokenRate.Limits;

/** The run these claims are, while it goes here. */
function goingOf(access: Repo.ContextAccess, c: Mod): CallsSql.Val | undefined {
  const { entity, sql } = access.context;
  return c.repoId === entity.repoId
    ? CallsSql.select(sql, c.run, c.attempt)
    : undefined;
}

/**
 * Count one call of the run whose claims `access` carries, before the call goes on. 401 once the run
 * ended or another try took its place. A call that isn't a read marks the run, whatever then comes of
 * it, so a run that may have changed something is never tried again. A refused call changes nothing.
 * Local SQL, in one transaction.
 */
function charge(
  access: Repo.ContextAccess,
  asked: TokenRate.Charge,
  now: number,
): Rate.State {
  const { context, claims } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const run = claims?.kind === "mod" ? goingOf(access, claims) : undefined;
    if (run === undefined)
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Bad credentials",
      });
    const nowS = Math.floor(now / 1000);
    const { state, next } = TokenRate.charge(
      CallsSql.selectRate(sql, run.hook),
      asked,
      HOOK_CALL_LIMITS,
      nowS,
    );
    if (next !== undefined) CallsSql.writeRate(sql, run.hook, next, nowS);
    if (state.refused === null && asked.meter.write)
      CallsSql.markWrote(sql, run.run);
    return state;
  });
}

/**
 * `body` as it's kept: a mod's under the line saying which mod wrote it and who answers for it, as a
 * `$.comment`'s is, first so that nothing in it can hide the line; anyone else's as it is.
 */
function signed(access: Repo.ContextAccess, body: string): string {
  const c = decidingClaims(access.claims);
  const run = c?.kind === "mod" ? goingOf(access, c) : undefined;
  return run === undefined ? body : `<sub>${run.line}</sub>\n\n${body}`;
}

/** Whether the caller is a mod's run. */
const isMod = (access: Pick<Repo.ContextAccess, "claims">): boolean =>
  decidingClaims(access.claims)?.kind === "mod";

/**
 * 403 where a mod sets any field of `asked` but `may`: a write open to whoever has the role also
 * rewrites other people's words, and a mod never does.
 */
function mustOnly<T extends object>(
  access: Repo.ContextAccess,
  asked: T,
  may: readonly (keyof T & string)[],
): void {
  if (!isMod(access)) return;
  const allowed: readonly string[] = may;
  const over = Object.entries(asked)
    .filter(([name, v]) => v !== undefined && !allowed.includes(name))
    .map(([name]) => name);
  if (over.length > 0)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: `a mod can't change ${over.join(", ")} here: it may set ${may.join(", ")}`,
    });
}

export { HOOK_CALL_LIMITS, charge, isMod, mustOnly, signed };

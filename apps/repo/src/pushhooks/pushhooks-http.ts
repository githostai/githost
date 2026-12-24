// The push hooks aspect's HTTP surface: can() at the edge, over one Tenant answer
// (readerMayWrite), then local SQL.
import { fileOf, MODS_DIR, type Mod } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { readerMayWrite } from "../releases/releases-ops.ts";
import { can, decidingClaims } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as TokenRate from "../repo/token-rate.ts";
import * as PushHooksCalls from "./pushhooks-calls-ops.ts";
import { PUSH_HOOKS_ROUTES } from "./pushhooks-routes.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksRuns from "./pushhooks-runs.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import * as PushHooksSecrets from "./pushhooks-secrets.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStart from "./pushhooks-start.ts";
import * as PushHooksStartable from "./pushhooks-startable.ts";
import * as PushHooksTry from "./pushhooks-try.ts";
import {
  type ListedMod,
  type Listing,
  ONLY_MODS,
  type RunRow,
} from "./pushhooks.ts";

/** A page of runs, when per_page doesn't say. */
const PER_PAGE = 30;

/** `per_page` clamped to 1..100 (default 30), and `before` a safe integer or absent, else 422. */
function pageOf(url: URL): { limit: number; before: number | null } {
  const per = Number(url.searchParams.get("per_page") ?? PER_PAGE);
  const limit =
    Number.isFinite(per) && per >= 1
      ? Math.min(Math.floor(per), PushHooksSql.RUNS_PAGE_MAX)
      : PER_PAGE;
  const b = url.searchParams.get("before");
  const before = b === null ? null : Number(b);
  if (before !== null && !Number.isSafeInteger(before))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "before must be a run id",
    });
  return { limit, before };
}

/**
 * Whether the reader is told what a run said: whoever can write here. A hook may see the text of a push
 * it refuses, and what it says can quote it, so on a public repository its words would publish the key
 * it kept out. Not a CI job or a mod, whatever its token may write: what they say may be read by more than writers.
 */
function hearsRuns(
  access: Pick<Repo.ContextAccess, "claims">,
  writes: boolean,
): boolean {
  const kind = decidingClaims(access.claims)?.kind;
  return writes && (kind === "user" || kind === "agent");
}

/**
 * A run for a reader who isn't told what it said: which hook, on what event, when and how it came out,
 * and whether it asked githost for a change.
 * Not where, on what or by whom, for any run: a refused push's branch is named nowhere else here, and
 * another hook that passed the same push has a run that names it too.
 */
const unsaid = (run: RunRow): RunRow => ({
  seq: run.seq,
  hook: run.hook,
  event: run.event,
  outcome: run.outcome,
  ms: run.ms,
  bundle: run.bundle,
  at: run.at,
  agent: "",
  ref: "",
  old: "",
  new: "",
  // Why a push of mods alone ran none is githost's own sentence, and says nothing of the push.
  message:
    run.outcome === "skipped" && run.message === ONLY_MODS ? ONLY_MODS : null,
  wrote: run.wrote,
  startRefused: run.startRefused,
  refusal: null,
});

/**
 * A run for a reader who's told what it said: why its start was refused only where they could start
 * that agent by hand (`could`, from PushHooksStartable.startableBy), since it can tell of the
 * agent's state; their message still says "didn't start acme/fixer" (githost#680).
 */
const said =
  (could: ReadonlySet<string>) =>
  (run: RunRow): RunRow =>
    run.refusal === null || could.has(run.refusal.agent.toLowerCase())
      ? run
      : { ...run, refusal: null };

/**
 * The mods, as their readers see them: how each landed, by name and never a credential, and how each named
 * start stands now for this reader (PushHooksStartable: the directory 1, each owner's home ≤ 3, for them all).
 * What was wrong with the credential one landed with is for those who can put it right (`hears`).
 */
async function listed(
  access: Repo.ContextAccess,
  mods: readonly Mod[],
  hears: boolean,
  withCode: boolean,
): Promise<ListedMod[]> {
  const { context } = access;
  const landed = mods.map((mod) => ({
    mod,
    landing: PushHooksSql.selectLanding(context.sql, mod.file),
  }));
  const starts = await PushHooksStartable.startsOf(
    context,
    landed.flatMap(({ mod, landing }) =>
      landing === null ? [] : [{ mods: [mod], landing: landing.act }],
    ),
    PushHooksStartable.readerOf(access),
  );
  return landed.map(({ mod, landing }) => {
    const credential =
      landing === null ? null : PushHooksLanding.cannotStart(landing.act);
    const theirs = starts.filter((s) => fileOf(s.hook) === mod.file);
    return {
      ...mod,
      path: `${MODS_DIR}/${mod.file}`,
      ...(withCode
        ? { code: PushHooksSql.selectCode(context.sql, mod.file) ?? undefined }
        : {}),
      permissions: PushHooksLanding.permissionsOf(mod),
      landed:
        landing === null || landing.act.accountId === null
          ? null
          : {
              by: landing.act.login,
              pull: landing.pull,
              startProblem:
                hears && mod.hooks.some((h) => h.start !== undefined)
                  ? credential
                  : null,
              starts:
                hears || credential === null
                  ? theirs
                  : theirs.map((s) => ({
                      ...s,
                      checked: false,
                      problem: null,
                    })),
            },
    };
  });
}

/** A mod's secrets (pushhooks-secrets.ts): whoever may change Actions secrets here. */
async function routeSecrets(
  access: Repo.ContextAccess,
  request: Request,
  path: string,
  params: Readonly<Record<string, string>>,
): Promise<Response> {
  // Granting one, or changing where it goes, is an administrator's. Listing and taking back are a writer's.
  await can(
    access,
    request.method === "PUT" ? "mods-secrets:admin" : "secrets:write",
  );
  if (path === "/push-hooks/secrets")
    return json(
      {
        secrets: PushHooksSecrets.selectGrants(access.context.sql),
        // 60's and 61's clients ask for this before they give a secret. Goes in the deploy after 62 (githost#931).
        eachMod: true,
      },
      200,
    );
  const name = params.name;
  if (name === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (request.method === "DELETE") {
    if (!PushHooksSecrets.revoke(access, name, Date.now()))
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: `the mods may not send ${name}`,
      });
    return new Response(null, { status: 204 });
  }
  const granted = PushHooksSecrets.parseGrant(
    await request.json(),
    access.context.env.PUBLIC_ORIGIN,
  );
  const { created } = PushHooksSecrets.grant(access, name, granted, Date.now());
  return created ? json({}, 201) : new Response(null, { status: 204 });
}

async function routePushHooks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    PUSH_HOOKS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  if (route.path.startsWith("/push-hooks/secrets"))
    return await routeSecrets(access, request, route.path, params);
  if (route.path === "/push-hooks/try")
    return json(await PushHooksTry.tryMod(access, await request.json()), 200);
  if (route.path === "/push-hooks/start-answer") {
    const answer = PushHooksStart.parseAnswer(await request.json());
    if (answer === null)
      throw new HttpError({ status: 400, message: "Not a start's answer" });
    PushHooksStart.answerStart(access.context, answer, Date.now());
    return new Response(null, { status: 204 });
  }
  if (route.path === "/push-hooks/calls/rate")
    return json(
      PushHooksCalls.charge(
        access,
        TokenRate.parse(await request.json()),
        Date.now(),
      ),
      200,
    );
  if (route.path === "/push-hooks/calls/begin")
    return json(
      await PushHooksRuns.begin(
        // As the run's own work, which no caller's claims judge.
        { context: access.context, claims: undefined, iss: undefined },
        PushHooksRuns.parseMessage(await request.json()),
      ),
      200,
    );
  if (route.path === "/push-hooks/calls/end") {
    PushHooksRuns.end(
      access.context,
      PushHooksRuns.parseEnded(await request.json()),
    );
    return new Response(null, { status: 204 });
  }
  const writes = await readerMayWrite(access);
  const hears = hearsRuns(access, writes);
  if (route.path === "/push-hooks/mods/:file/refused") {
    const mod = PushHooksSql.selectMod(access.context.sql, params.file ?? "");
    if (mod === null)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    const all = PushHooksSql.selectRefusals(access.context.sql, mod);
    return json(hears ? all : { ...all, latest: all.latest.map(unsaid) }, 200);
  }
  const { limit, before } = pageOf(url);
  const { sql } = access.context;
  const mods = PushHooksSql.selectMods(sql);
  const runs = PushHooksSql.selectRuns(sql, limit, before, writes);
  const stopped = PushHooksSql.selectStopped(sql, writes);
  const failed = PushHooksSql.selectFailed(sql, mods, writes, Date.now());
  const refused = PushHooksSql.selectRefused(sql, mods);
  // The directory 1 and each owner's home ≤ MAX_HOMES, as listed asks too: at most 8 calls here.
  const could = hears
    ? await PushHooksStartable.startableBy(
        access.context,
        PushHooksStartable.readerOf(access),
        [...runs, ...stopped, ...failed].flatMap((r) =>
          r.refusal === null ? [] : [r.refusal.agent],
        ),
      )
    : new Set<string>();
  const listing: Listing = {
    mods: await listed(
      access,
      mods,
      hears,
      url.searchParams.get("code") === "1",
    ),
    registering: PushHooksSql.selectRegistering(sql, Date.now()),
    schedules: PushHooksSchedule.scheduled(sql),
    runs: runs.map(hears ? said(could) : unsaid),
    stopped: stopped.map(hears ? said(could) : unsaid),
    failed: failed.map(hears ? said(could) : unsaid),
    refused: refused.map(hears ? said(could) : unsaid),
    limit,
  };
  return json(listing, 200);
}

export { hearsRuns, pageOf, routePushHooks };

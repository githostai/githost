// Point-in-time recovery of one repository's or account's Durable Object
// (docs/selfhost/data.md, "On a bad day"):
//
//   POST /api/admin/pitr {object: "repo" | "account", name, at | bookmark, reason?}
//     → 200 {object, name, bookmark, undo}
//
// A repository is `owner/name`; an account is a person's or organization's login, or an agent's
// `owner/name`. `at` is an ISO 8601 time in the last 30 days; `bookmark` a bookmark, such as an
// earlier recovery's `undo`, which recovers to just before it. The directory is D1, which recovers
// with D1's own Time Travel (`wrangler d1 time-travel restore`), outside the host; a Tenant isn't
// recovered here (its rows are rebuilt from the repositories' and accounts' facts).
//
// Before anything goes back, the owner's Tenant writes down who asks, for when and why, and tells the owners
// (githost#766): what goes back takes its own log with it. Nothing goes back to a time where that can't be written. A
// bookmark, which undoes a recovery that went wrong, goes ahead: the Tenant is asked again after it, and where that
// fails too the answer's `warning` says the owners weren't told.
//
// Checked as main checked: the caller (a site administrator: 401, 403), the object (400), the
// moment (400), the name (400), then the name on the directory's primary (404 where main would
// have recovered an object nobody names). The object's `POST /pitr` refusing the moment (local
// development keeps no history; Cloudflare, nothing past 30 days) is 422 with its reason. Then
// `POST /pitr/restart` ends the object's session, a call that always fails, and an account's
// `POST /pitr/ended`, on the recovered one, ends the totals it was sending the budgets above it and
// tells its home what it is now. Tried twice; when neither gets there the answer's `warning` says so.
// An account's answer has a `note` too: what going back undid. A repository's `POST /pitr/ended` keeps it
// private where it's private now, and tells its owner's lists what it is again; one that had another
// owner at that moment, or wasn't there, is put back as it was, and the answer is 422; 500 where that
// failed twice, with the command that does it.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the directory's primary (1), a
// repository's Tenant (1), the Tenant's note of it (at most 2), the object's /pitr and /pitr/restart (2), its /pitr/ended (at most 2), and a repository put back (3: tried twice).
import { failureLine } from "@githost/lib/failure-line";
import {
  endPitr,
  pitrAccount,
  restartAccount,
} from "@githost/auth/account-client";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  primary,
  repoByNameQuery,
  repoTenantQuery,
} from "@githost/directory/read";
import { HttpError, errorText } from "@githost/lib/http-error";
import type { PitrAnswer, PitrTarget } from "@githost/lib/pitr";
import * as RepoClient from "@githost/repo/repo-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The longest names taken (main's): a repository's `owner/name`, an account's login. */
const MAX_REPO_NAME = 200;
const MAX_ACCOUNT_NAME = 100;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface PitrAsk {
  readonly object: "repo" | "account";
  readonly name: string;
  readonly to: PitrTarget;
}

/** The body, checked in main's order: object, moment, name. 400 for anything else. */
async function readAsk(request: Request): Promise<PitrAsk> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(v)) return badRequest("body must be a JSON object");
  const object = v["object"];
  if (object === "registry")
    return badRequest(
      "the directory is D1 now: recover it with wrangler d1 time-travel restore",
    );
  if (object !== "repo" && object !== "account")
    return badRequest("object must be repo or account");
  const bookmark = v["bookmark"];
  const at = v["at"];
  const to: PitrTarget =
    typeof bookmark === "string" && bookmark !== ""
      ? { bookmark }
      : typeof at === "string" && !Number.isNaN(Date.parse(at))
        ? { at: Date.parse(at) }
        : badRequest(
            "give at (an ISO 8601 time in the last 30 days) or bookmark",
          );
  const name = v["name"];
  const max = object === "repo" ? MAX_REPO_NAME : MAX_ACCOUNT_NAME;
  if (typeof name !== "string" || name.length > max)
    return badRequest("name must be a string");
  if (object === "repo" && ownerAndName(name) === undefined)
    return badRequest("name must be owner/name");
  return { object, name, to };
}

/** `owner/name`, or undefined when it isn't one. */
function ownerAndName(
  full: string,
): { readonly owner: string; readonly name: string } | undefined {
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    return undefined;
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

const noSuch = (object: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such " + (object === "repo" ? "repository" : "account"),
  });
};

const NOT_ENDED =
  "The account is recovered, but it hasn't finished: some of what it spends next may not be counted in a budget above it, and its owner's side may still go by what it was before. An agent may be refused until then. It keeps trying by itself; if this is still so in a few minutes, run the same recovery again";

const REPO_NOT_ENDED =
  "The repository is recovered, but it hasn't finished. If it was made private since that moment, it may be public: check its visibility now. Its owner's lists and search may still show it as it was before. Run the same recovery again";

const NOT_TOLD =
  "Its owner hasn't been told, and their audit log doesn't say it went back, because that couldn't be written. Tell them yourself";

const KEPT_NARROWER =
  "More people could read the repository at that moment than may now, so it stays as it is now. Change who can read it in its settings if that's not what you want";

const NUMBERS_UNKNOWN =
  "Its storage couldn't say how far its issue numbers had got, so a new issue may take the number of one opened after that moment. Projects and notifications elsewhere may take it for the old one";

const SOME_UNTOLD =
  "Some of its forks, of the repositories with pull requests from it, or of the Projects its issues are in may still go by what it was before";

/** It's another owner's, or nobody's, and couldn't be put back: what it is now, and how to finish. */
const notPutBack = (name: string, undo: string): HttpError =>
  new HttpError({
    status: 500,
    type: "pitr-not-undone",
    message:
      "The repository had another owner at that moment, or wasn't there, and putting it back as it was failed twice. Until it's put back, that owner may be able to open it, and decide who else can. Put it back now: pnpm data back repo " +
      name +
      " --bookmark " +
      undo,
  });

/** Whether a recovered repository can't stay so: it's another owner's there, or isn't there at all. */
const unrecoverable = (error: unknown): boolean =>
  error instanceof HttpError && (error.status === 422 || error.status === 404);

/** What going back undoes, which whoever asked may have to do again. */
const BACK =
  "The account is as it was at that moment. Tokens and keys revoked since work again, and a stop, a revocation, a retirement, or a limit set on what it may start, since then is undone: do again any you still want";

/**
 * @route POST /api/admin/pitr
 */
async function postPitr(call: AdminCall): Promise<Response> {
  const { caller, req, reason } = await siteAdmin(call);
  const ask = await readAsk(call.request);
  const { env, directory } = call;
  const pair = ownerAndName(ask.name);
  const [repos, accounts, agents] = await primary(directory, [
    repoByNameQuery(
      ask.object === "repo" ? (pair?.owner ?? "") : "",
      ask.object === "repo" ? (pair?.name ?? "") : "",
    ),
    accountsByLoginsQuery(
      ask.object === "account" && pair === undefined ? [ask.name] : [],
    ),
    agentsByLoginsQuery(
      ask.object === "account" && pair !== undefined ? [ask.name] : [],
    ),
  ] as const);

  const claim = async (callee: "repo" | "auth"): Promise<string> =>
    await serviceClaim(
      env.SERVICE_KEYS,
      {
        callee,
        purpose: "admin",
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    );

  /**
   * Written down and told before it happens: see the top. Answers what to do once it has gone back: ask again where a
   * bookmark went ahead untold, and what the answer warns of if that fails too.
   */
  const noteFirst = async (
    tenantId: number,
    kind: "repository" | "account" | "agent",
    id: number,
  ): Promise<() => Promise<string | undefined>> => {
    // One id for both asks: a first one kept whose answer was lost isn't kept, or told, twice.
    const act = crypto.randomUUID();
    const note = async (): Promise<void> => {
      await TenantClient.noteRestore(
        { TenantDomain: env.TenantDomain, token: await claim("repo"), reason },
        { tenantId },
        { act, on: { kind, id }, to: "at" in ask.to ? ask.to.at : null },
      );
    };
    try {
      await note();
    } catch (error) {
      if ("at" in ask.to) throw error;
      console.error(failureLine("pitr: not written down before", error));
      return async () =>
        await note().then(
          () => undefined,
          () => NOT_TOLD,
        );
    }
    return () => Promise.resolve(undefined);
  };

  let done: PitrAnswer;
  let warning: string | undefined;
  let untold: string | undefined;
  let note: string | undefined;
  let name: string;
  if (ask.object === "repo") {
    const repo = repos[0] ?? noSuch("repo");
    name = repo.owner + "/" + repo.name;
    const access = { RepoDomain: env.RepoDomain, token: await claim("repo") };
    const [tenants] = await primary(directory, [
      repoTenantQuery(repo.id),
    ] as const);
    const tellAfter = await noteFirst(
      tenants[0]?.tenant ?? repo.owner_id,
      "repository",
      repo.id,
    );
    const set = await RepoClient.pitr(access, repo.id, ask.to);
    done = set;
    untold = await tellAfter();
    await RepoClient.restart(access, repo.id).catch(() => {});
    const ended = {
      at: Date.now(),
      ownerId: repo.owner_id,
      name: repo.name,
      was: set.was,
    };
    const end = () => RepoClient.endPitr(access, repo.id, ended);
    try {
      const { keptNarrower } = await end().catch((error: unknown) =>
        unrecoverable(error) ? Promise.reject(error) : end(),
      );
      const notes = [
        ...(keptNarrower ? [KEPT_NARROWER] : []),
        ...(set.was === null ? [NUMBERS_UNKNOWN] : []),
        ...(set.was === null || set.was.forks.cut || set.was.projects.cut
          ? [SOME_UNTOLD]
          : []),
      ];
      if (notes.length > 0) note = notes.join(". ");
    } catch (error) {
      if (unrecoverable(error)) {
        // Back to just before, whose streams never stopped.
        const back = () =>
          RepoClient.pitr(access, repo.id, { bookmark: set.undo });
        try {
          await back().catch(back);
        } catch (failed) {
          console.error(
            "pitr: " + name + " couldn't be put back: " + errorText(failed),
          );
          throw notPutBack(name, set.undo);
        }
        await RepoClient.restart(access, repo.id).catch(() => {});
        throw new HttpError({
          status: 422,
          type: "pitr-refused",
          message:
            "The repository had another owner at that moment, or wasn't there, so it's back as it was. Choose a later moment",
        });
      }
      warning = REPO_NOT_ENDED;
    }
  } else {
    const person = accounts[0];
    const agent = agents[0];
    const account =
      person !== undefined
        ? { id: person.id, login: person.login, home: person.id }
        : agent !== undefined
          ? {
              id: agent.id,
              login: agent.owner + "/" + agent.name,
              home: agent.owner_id,
            }
          : noSuch("account");
    name = account.login;
    const access = {
      AccountDomain: env.AccountDomain,
      token: await claim("auth"),
    };
    const ref = { accountId: account.id };
    note = BACK;
    const tellAfter = await noteFirst(
      account.home,
      account.id === account.home ? "account" : "agent",
      account.id,
    );
    done = await pitrAccount(access, ref, ask.to);
    untold = await tellAfter();
    await restartAccount(access, ref).catch(() => {});
    // The same moment in both, so a second that follows a lost answer changes nothing.
    const at = Date.now();
    warning = await endPitr(access, ref, at)
      .catch(() => endPitr(access, ref, at))
      .then(
        () => undefined,
        () => NOT_ENDED,
      );
  }
  const warnings = [warning, untold].filter((w) => w !== undefined);
  return Response.json({
    object: ask.object,
    name,
    bookmark: done.bookmark,
    undo: done.undo,
    ...(note === undefined ? {} : { note }),
    ...(warnings.length === 0 ? {} : { warning: warnings.join(". ") }),
  });
}

export { postPitr };

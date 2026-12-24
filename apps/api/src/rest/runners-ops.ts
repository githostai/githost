// Runners over REST (docs/api/runners.md): a person's under `/api/v3/user/runners`, an organization's
// under `/api/v3/orgs/:org/runners`. A computer is added with a code: from Settings → Computers, or here, on
// the person's own full-access token (`…/runners/joins`, auth's join-ops.ts says who may). On a token
// githost never shows the computer's three words: the yes brings them from the computer's terminal, and a
// wrong one ends the code.
//
// auth's runner aspect decides who may (runner-ops.ts: a person's runners are their own, an org's
// its owners' to change and its members' to read; an agent holds none) and checks the body; the
// runner's RunnerQueue is constructed, sized and revoked after it, on the caller's seal, as
// Settings → Computers does (apps/web/src/lib/account/runners.ts), so the queue takes no more than
// the owner allows and a removed runner takes nothing.
//
// Subrequests, past the caller's (CALLER_CALLS): an org's id from the directory (1); then list 2
// (auth's list, the creators' names), register 2 (auth, the queue's construct), show 3 (auth's
// runner and the queue's view together, the names), rename 2 (auth, the creator's name), remove 2;
// who may start agents on a computer 2 (auth's list, the names), and a change to it 3 (the account's
// id from the directory, auth's change, the names); a join's code, look, yes or refusal 1 (auth's);
// the repositories it runs workflows for 2 (the queue's list, the names), an offer 5 (auth's list for
// who added it and the queue's list together, the repository from the directory, the repository's
// list, the queue's), a withdrawal 3 (the queue's list, the queue's, the repository's), and 4 when
// the queue's list doesn't have the name (the repository from the directory).
import * as JoinClient from "@githost/auth/join-client";
import type * as AuthJoin from "@githost/auth/join";
import * as RunnerClient from "@githost/auth/runner-client";
import type * as AuthRunner from "@githost/auth/runner";
import {
  accountByLogin,
  agentsByLogins,
  namedByIds,
  repoByName,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CiComputersClient from "@githost/repo/ci-computers-client";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import {
  READ_METER,
  WRITE_METER,
  callerOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** The newest jobs one runner's view shows (main's RUNNER_JOBS_SHOWN). */
const JOBS_SHOWN = 20;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** Whose runners: the caller's own (`user`), or an organization's by login. */
type Owner =
  | { readonly kind: "user" }
  | { readonly kind: "org"; readonly login: string };

/** The owner's account, and the caller's seal for auth and the queue. */
interface Resolved {
  readonly accountId: number;
  readonly login: string;
  readonly type: "User" | "Organization";
  readonly seal: string;
  readonly caller: RestCaller & { readonly seal: string };
}

async function resolve(
  call: RestCall,
  owner: Owner,
  write: boolean,
): Promise<Resolved> {
  const caller = await callerOf(call, write ? WRITE_METER : READ_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (owner.kind === "user")
    return {
      accountId: caller.principal.id,
      login: caller.principal.login,
      type: "User",
      seal: caller.seal,
      caller: { ...caller, seal: caller.seal },
    };
  const org = await accountByLogin(call.directory, owner.login);
  if (org === undefined || org.type !== "Organization") throw notFound();
  return {
    accountId: org.id,
    login: org.login,
    type: "Organization",
    seal: caller.seal,
    caller: { ...caller, seal: caller.seal },
  };
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A runner as main answered it: its creator by login. */
function runnerOut(r: AuthRunner.View, owner: string, creator: string | null) {
  return {
    id: r.id,
    name: r.name,
    // What githost-runner there calls it, where its owner gave it another name; null where that's its name.
    calls_itself: r.callsItself,
    kind: r.kind,
    capacity: r.capacity,
    owner,
    created_at: iso(r.createdAt),
    created_by: creator,
    online: r.online,
    last_used_at: iso(r.lastUsedAt),
    removed_at: iso(r.revokedAt),
    removed_by: r.revokedBy,
  };
}

const accountAccess = (call: RestCall, seal: string) => ({
  AccountDomain: call.env.AccountDomain,
  token: seal,
});

const queueAccess = (
  call: RestCall,
  seal: string,
): RunnerQueue.DomainAccess => ({
  RunnerQueueDomain: call.env.RunnerQueueDomain,
  token: seal,
});

/** Accounts' and agents' logins by id, from the directory: one batch. */
async function loginsOf(
  call: RestCall,
  ids: readonly number[],
): Promise<(id: number) => string | null> {
  const named = await namedByIds(call.directory, ids);
  return (id) =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "Problems parsing JSON",
    });
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "Problems parsing JSON",
    });
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/** A runner id as auth mints them, else 404 before any call. */
function runnerIdOf(id: string): string {
  if (!/^[0-9a-f]{16}$/.test(id)) throw notFound();
  return id;
}

async function list(call: RestCall, owner: Owner): Promise<Response> {
  const o = await resolve(call, owner, false);
  const all = await RunnerClient.listRunners(accountAccess(call, o.seal), {
    accountId: o.accountId,
  });
  const live = all.runners.filter((r) => r.revokedAt === null);
  const removed = all.removed;
  const login = await loginsOf(
    call,
    [...live, ...removed].map((r) => r.createdBy),
  );
  return json({
    total_count: live.length,
    runners: live.map((r) => runnerOut(r, o.login, login(r.createdBy))),
    // Removed in the last 30 days, newest first, with who removed it: the owner or the computer itself.
    removed: removed.map((r) => runnerOut(r, o.login, login(r.createdBy))),
  });
}

async function show(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, false);
  const [r, v] = await Promise.all([
    RunnerClient.getRunner(
      accountAccess(call, o.seal),
      { accountId: o.accountId },
      runnerId,
    ),
    RunnerQueueClient.view(queueAccess(call, o.seal), { runnerId }),
  ]);
  if (r.revokedAt !== null || v.runner.ownerId !== o.accountId)
    throw notFound();
  const jobs = v.jobs.slice(0, JOBS_SHOWN);
  const login = await loginsOf(call, [
    r.createdBy,
    ...v.sessions.map((s) => s.agentId),
    ...jobs.map((j) => j.agentId),
  ]);
  return json({
    ...runnerOut(r, o.login, login(r.createdBy)),
    online: RunnerQueueClient.isOnline(v, r),
    seen_at: iso(v.runner.seenAt),
    disk_free: v.runner.diskFree,
    // What it runs, as githost-runner last reported it: null where it hasn't said.
    runner_version: v.runner.runnerVersion,
    runner_installed_version: v.runner.runnerInstalledVersion,
    claude_code_version: v.runner.claudeCodeVersion,
    sessions: v.sessions.map((s) => ({
      id: s.id,
      agent: login(s.agentId),
      state: s.state,
      since: iso(s.since),
      native_id: s.nativeId,
      ...(s.why !== null ? { why: s.why } : {}),
    })),
    folders: v.folders.map((f) => ({
      agent: f.agent,
      bytes: f.bytes,
      at: iso(f.at),
    })),
    // What each folder holds, for whoever added the computer alone (its queue decides). Absent for anyone else.
    ...(v.agentFolders === undefined ? {} : { agent_folders: v.agentFolders }),
    jobs: jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      agent: login(j.agentId),
      session: j.session,
      state: j.state,
      tries: j.tries,
      created_at: iso(j.createdAt),
      done_at: iso(j.doneAt),
      result: j.result,
    })),
    jobs_truncated: v.jobs.length > JOBS_SHOWN,
    jobs_pruned_before: iso(v.jobsPrunedBefore),
  });
}

/** PATCH `{name}`: what to call it on githost. auth decides who may and which names do, and tells its queue. */
async function rename(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, true);
  const { name } = await bodyOf(call.request);
  if (typeof name !== "string")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "name: what to call the computer",
    });
  const r = await RunnerClient.renameRunner(
    accountAccess(call, o.seal),
    { accountId: o.accountId },
    runnerId,
    name,
  );
  const login = await loginsOf(call, [r.createdBy]);
  return json(runnerOut(r, o.login, login(r.createdBy)));
}

async function remove(
  call: RestCall,
  owner: Owner,
  id: string,
): Promise<Response> {
  const runnerId = runnerIdOf(id);
  const o = await resolve(call, owner, true);
  await RunnerClient.removeRunner(
    accountAccess(call, o.seal),
    { accountId: o.accountId },
    runnerId,
  );
  // Its queue refuses new jobs and the runner takes nothing more, even on a seal minted before.
  await RunnerQueueClient.revoke(queueAccess(call, o.seal), { runnerId });
  return new Response(null, { status: 204 });
}

/** A computer's list as REST answers it: whoever registered it, and the others, by login. */
async function allowedOut(
  call: RestCall,
  list: AuthRunner.AllowedList,
): Promise<Response> {
  const login = await loginsOf(call, [
    list.createdBy,
    ...list.allowed.flatMap((a) => [a.allowedId, a.addedBy]),
  ]);
  return json({
    registered_by: login(list.createdBy),
    allowed: list.allowed.map((a) => ({
      login: login(a.allowedId),
      added_by: login(a.addedBy),
      added_at: iso(a.addedAt),
    })),
  });
}

/** A person's login, or an agent's `owner/name`, to its id; 404 for none. */
async function idOfLogin(call: RestCall, login: string): Promise<number> {
  const found = login.includes("/")
    ? (await agentsByLogins(call.directory, [login])).get(login.toLowerCase())
    : await accountByLogin(call.directory, login);
  if (found === undefined) throw notFound();
  return found.id;
}

/**
 * Who may start agents on a computer: GET the list; PUT or DELETE `…/allowed/<login>` to add someone,
 * a person or an agent (`owner/name`), or take them off. Whoever registered it is always on it.
 *
 * @route GET /api/v3/user/runners/:runner_id/allowed
 * @route PUT /api/v3/user/runners/:runner_id/allowed/:login
 * @route DELETE /api/v3/user/runners/:runner_id/allowed/:login
 * @route GET /api/v3/orgs/:org/runners/:runner_id/allowed
 * @route PUT /api/v3/orgs/:org/runners/:runner_id/allowed/:login
 * @route DELETE /api/v3/orgs/:org/runners/:runner_id/allowed/:login
 */
async function allowedRoute(
  call: RestCall,
  owner: Owner,
  id: string,
  login: string | undefined,
): Promise<Response> {
  const m = call.request.method;
  const runnerId = runnerIdOf(id);
  if (login === undefined && m === "GET") {
    const o = await resolve(call, owner, false);
    return await allowedOut(
      call,
      await RunnerClient.listAllowed(
        accountAccess(call, o.seal),
        { accountId: o.accountId },
        runnerId,
      ),
    );
  }
  if (login !== undefined && (m === "PUT" || m === "DELETE")) {
    const o = await resolve(call, owner, true);
    const allowedId = await idOfLogin(call, login);
    return await allowedOut(
      call,
      await RunnerClient.changeAllowed(
        accountAccess(call, o.seal),
        { accountId: o.accountId },
        runnerId,
        allowedId,
        m === "PUT" ? "added" : "removed",
      ),
    );
  }
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

const repoAccess = (call: RestCall, seal: string) => ({
  RepoDomain: call.env.RepoDomain,
  token: seal,
});

/** What a computer does with workflow jobs, as REST answers it. */
async function workflowsOut(
  call: RestCall,
  w: RunnerQueue.WorkflowsAnswer,
): Promise<Response> {
  const login = await loginsOf(
    call,
    w.repos.map((r) => r.offeredBy),
  );
  return json({
    name: w.name,
    os: w.os,
    arch: w.arch,
    refused: w.refused,
    repositories: w.repos.map((r) => ({
      id: r.repoId,
      full_name: r.fullName,
      offered_by: login(r.offeredBy),
      offered_at: iso(r.offeredAt),
    })),
  });
}

const refusal = (status: number, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });

/**
 * The repositories whose `runs-on: self-hosted` jobs a computer takes (githost#463): GET the list; PUT
 * `…/workflows/<owner>/<repo>` to offer the computer for one, DELETE to take it off. The same checks as
 * the computer's page (apps/web/src/lib/account/runners.ts, workflowsPost), in the same order: only
 * whoever added the computer offers it, since jobs run there as them; the repository decides that they
 * administer it, as a person signed in or on their own full-access token (ci-computers-ops.ts); the
 * computer's queue that it's the owner's. An offer is written to the repository's list first and the
 * queue's second, and a withdrawal the other way round, so a change half done leaves the computer
 * refusing. A repository they can't see answers as one that isn't there.
 *
 * @route GET /api/v3/user/runners/:runner_id/workflows
 * @route PUT /api/v3/user/runners/:runner_id/workflows/:owner/:repo
 * @route DELETE /api/v3/user/runners/:runner_id/workflows/:owner/:repo
 * @route GET /api/v3/orgs/:org/runners/:runner_id/workflows
 * @route PUT /api/v3/orgs/:org/runners/:runner_id/workflows/:owner/:repo
 * @route DELETE /api/v3/orgs/:org/runners/:runner_id/workflows/:owner/:repo
 */
async function workflowsRoute(
  call: RestCall,
  owner: Owner,
  id: string,
  rest: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  const runnerId = runnerIdOf(id);
  const ref = { runnerId };
  if (rest.length === 0 && m === "GET") {
    const o = await resolve(call, owner, false);
    // The list is repositories' names, private ones too: a token narrowed to some repositories
    // mustn't learn the others'.
    if (o.caller.principal?.token !== null)
      throw refusal(
        403,
        "forbidden",
        "A fine-grained token can't list a computer's workflow repositories: use a full-access token or sign in",
      );
    return await workflowsOut(
      call,
      await RunnerQueueClient.workflowsOf(queueAccess(call, o.seal), ref),
    );
  }
  const [repoOwner, repoName] = rest;
  if (
    rest.length !== 2 ||
    repoOwner === undefined ||
    repoName === undefined ||
    repoOwner === "" ||
    repoName === ""
  )
    throw notFound();
  const named = `${repoOwner}/${repoName}`;
  if (m === "DELETE") {
    const o = await resolve(call, owner, true);
    const w = await RunnerQueueClient.workflowsOf(
      queueAccess(call, o.seal),
      ref,
    );
    // The repository it names now, else the one that was offered under it (renamed since, say): with both
    // offered, taking the older one would leave the one named still running jobs there.
    const current = (await repoByName(call.directory, repoOwner, repoName))?.id;
    const repoId = w.repos.some((r) => r.repoId === current)
      ? current
      : (w.repos.find((r) => r.fullName.toLowerCase() === named.toLowerCase())
          ?.repoId ?? current);
    if (repoId === undefined) throw notFound();
    await RunnerQueueClient.withdrawWorkflows(
      queueAccess(call, o.seal),
      ref,
      repoId,
    );
    // The computer's own side is done: it takes no more and stops what's running. The repository's list
    // follows when this person administers it, and otherwise at the next job it tries to send here.
    await CiComputersClient.withdraw(
      repoAccess(call, o.seal),
      { repoId },
      runnerId,
    ).catch((e: unknown) => {
      if (!(e instanceof HttpError) || (e.status !== 403 && e.status !== 404))
        throw e;
    });
    return new Response(null, { status: 204 });
  }
  if (m === "PUT") {
    const o = await resolve(call, owner, true);
    // What the computer is comes from its own queue, never the request.
    const [w, { createdBy }] = await Promise.all([
      RunnerQueueClient.workflowsOf(queueAccess(call, o.seal), ref),
      RunnerClient.listAllowed(
        accountAccess(call, o.seal),
        { accountId: o.accountId },
        runnerId,
      ),
    ]);
    if (createdBy !== o.caller.principal?.id)
      throw refusal(
        403,
        "forbidden",
        "Only whoever added this computer can offer it for workflows: jobs run there as them",
      );
    if (w.refused !== null)
      throw refusal(
        422,
        "workflows-refused",
        `This computer can't take workflow jobs: ${w.refused}`,
      );
    if (w.os === null || w.arch === null)
      throw refusal(
        409,
        "system-unsaid",
        "This computer hasn't said what system it runs yet: start githost-runner on it, and try again once it's online",
      );
    const found = await repoByName(call.directory, repoOwner, repoName);
    if (found === undefined) throw notFound();
    const repoId = found.id;
    const fullName = `${found.owner}/${found.name}`;
    try {
      await CiComputersClient.offer(
        repoAccess(call, o.seal),
        { repoId },
        {
          runnerId,
          ownerId: o.accountId,
          name: w.name,
          os: w.os,
          arch: w.arch,
        },
      );
    } catch (e) {
      // One that's there and isn't theirs to see is answered as one that isn't there.
      if (e instanceof HttpError && e.status === 404) throw notFound();
      throw e;
    }
    const offered = await RunnerQueueClient.offerWorkflows(
      queueAccess(call, o.seal),
      ref,
      { repoId, fullName },
    );
    return json({
      id: offered.repoId,
      full_name: offered.fullName,
      offered_by: o.caller.principal.login,
      offered_at: iso(offered.offeredAt),
    });
  }
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

/**
 * @route GET /api/v3/user/runners
 * @route GET /api/v3/user/runners/:runner_id
 * @route PATCH /api/v3/user/runners/:runner_id
 * @route DELETE /api/v3/user/runners/:runner_id
 * @route GET /api/v3/orgs/:org/runners
 * @route GET /api/v3/orgs/:org/runners/:runner_id
 * @route PATCH /api/v3/orgs/:org/runners/:runner_id
 * @route DELETE /api/v3/orgs/:org/runners/:runner_id
 */
async function runnersRoute(
  call: RestCall,
  owner: Owner,
  id: string | undefined,
): Promise<Response> {
  const m = call.request.method;
  if (id === undefined) {
    if (m === "GET") return await list(call, owner);
  } else {
    if (m === "GET") return await show(call, owner, id);
    if (m === "PATCH") return await rename(call, owner, id);
    if (m === "DELETE") return await remove(call, owner, id);
  }
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

/** A join as REST answers it: never its words, which a yes on a token brings from the computer. */
function joinOut(j: AuthJoin.View) {
  return {
    id: j.id,
    state: j.state,
    expires_at: iso(j.expiresAt),
    computer:
      j.computer === null
        ? null
        : {
            name: j.computer.name,
            system: j.computer.system,
            ip: j.computer.ip,
            place: j.computer.place,
            answered_at: iso(j.computer.answeredAt),
          },
    runner_id: j.runnerId,
  };
}

/** A join id as auth mints them (`<account id>-<32 hex>`), else 404 before any call. */
function joinIdOf(id: string): string {
  if (!/^[1-9][0-9]*-[0-9a-f]{32}$/.test(id)) throw notFound();
  return id;
}

/**
 * `…/runners/joins`: a code for one computer (POST), how a join stands (GET `/:join_id`), the yes with
 * the computer's three words (POST `/:join_id/add`), or not this computer (POST `/:join_id/refuse`).
 */
async function joinsRoute(
  call: RestCall,
  owner: Owner,
  rest: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  const [id, verb] = rest;
  if (id === undefined && m === "POST") {
    const o = await resolve(call, owner, true);
    const made = await JoinClient.make(accountAccess(call, o.seal), {
      accountId: o.accountId,
    });
    return json(
      { id: made.id, code: made.code, expires_at: iso(made.expiresAt) },
      201,
    );
  }
  if (id !== undefined && verb === undefined && m === "GET") {
    const joinId = joinIdOf(id);
    const o = await resolve(call, owner, false);
    return json(
      joinOut(
        await JoinClient.look(
          accountAccess(call, o.seal),
          { accountId: o.accountId },
          joinId,
        ),
      ),
    );
  }
  if (id !== undefined && verb === "add" && m === "POST") {
    const joinId = joinIdOf(id);
    const o = await resolve(call, owner, true);
    const { words, name } = await bodyOf(call.request);
    const said = Array.isArray(words)
      ? words.every((w) => typeof w === "string")
        ? words.join(" ")
        : ""
      : typeof words === "string"
        ? words
        : "";
    if (said === "")
      throw new HttpError({
        status: 422,
        type: "invalid",
        message:
          "words: the three words the computer's terminal shows, as one string or a list",
      });
    if (name !== undefined && name !== null && typeof name !== "string")
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "name: what to call the computer, as a string",
      });
    return json(
      joinOut(
        await JoinClient.add(
          accountAccess(call, o.seal),
          { accountId: o.accountId },
          joinId,
          {
            words: said,
            others: [],
            name: name ?? undefined,
          },
        ),
      ),
    );
  }
  if (id !== undefined && verb === "refuse" && m === "POST") {
    const joinId = joinIdOf(id);
    const o = await resolve(call, owner, true);
    await JoinClient.refuse(
      accountAccess(call, o.seal),
      { accountId: o.accountId },
      joinId,
    );
    return new Response(null, { status: 204 });
  }
  if (
    rest.length <= 2 &&
    (verb === undefined || verb === "add" || verb === "refuse")
  )
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method Not Allowed",
    });
  throw notFound();
}

export type { Owner };
export {
  allowedRoute,
  bodyOf,
  iso,
  joinsRoute,
  resolve,
  runnersRoute,
  workflowsRoute,
};

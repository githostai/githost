// Computers (an organization's Runners) as the settings pages read and write them, a person's or an organization's, on the
// auth's and repo's clients with the viewer's seal: the owner's list, each runner's row and its credential on
// the owner's Account (auth's runner client), and a runner's own view (when it last reported, its
// free disk, its sessions, folders and newest jobs) on its RunnerQueue (repo). The shapes are
// lib/sessions.ts's Runner.
//
// Bounds, in subrequests: listRunners 1 (the Account's list); withAdders 1 (the directory's names);
// loadRunner 6 (the sign-in info, once a request, for the newest githost-runner; the Account's runner, who may start agents on it, its RunnerQueue's view and what it does
// with workflow jobs together, then the directory's names); runnersPost 2 (allow: the directory's id for a login, then the
// Account's list; disallow: the list alone, or with those they started stopped, that and the RunnerQueue's stop; a code: the Account's make, 1; a name: the Account's rename, 1; an update: the Account's, which asks the queue, 1; the others: the Account's remove, then the same on the runner's
// RunnerQueue: constructed or revoked, so the queue takes no more than
// the owner allows and a removed runner takes nothing); workflowsPost (githost#463) 5 at most: an offer
// reads what the queue says of the computer, who added it, and the repository's id by name, then writes the
// repository's list and the queue's, in that order; a withdrawal the queue's then the repository's.

import type * as Service from "@githost/auth/service";
import type { AgentFolders } from "@githost/lib/agent-folders";

import * as RunnerClient from "@githost/auth/runner-client";
import type * as AuthRunner from "@githost/auth/runner";
import type { RunnerUpdate } from "@githost/lib/runner-versions";
import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  MAX_NAMED,
  namedByIds,
  namedByIdsWithRepos,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CiComputersClient from "@githost/repo/ci-computers-client";
import { repoByName } from "@githost/directory/read";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import { onRepo } from "../repo/collab";
import type { Runner } from "../sessions";
import type { InCodespaces } from "@githost/lib/held-words";
import type { WhereCodespace } from "../where";
import type { Services } from "../services/request";
import { makeJoin, type JoinMade } from "./join";
import * as TakingOff from "./taking-off";

/** Whose runners: the account's id (the viewer's, or an org's) and its login. */
export interface RunnersOwner {
  readonly id: number;
  readonly login: string;
  /** A person's or an organization's: its RunnerQueue is constructed with it. */
  readonly type: "User" | "Organization";
}

/** Someone its registrant lets start agents on a computer. */
export interface RunnerAllowed {
  readonly id: number;
  /** A person's login or an agent's `owner/name`; null when the directory no longer has them. */
  readonly login: string | null;
  readonly agent: boolean;
  readonly addedAt: number;
}

/** A runner's page: the runner, and who may start agents on it besides whoever registered it. */
export interface RunnerPage extends Runner {
  readonly allowed: readonly RunnerAllowed[];
  /** The agents on it, and on whose right each is there (githost#1037). */
  readonly on: readonly TakingOff.On[];
  /** Only whoever registered it adds someone, or offers it for workflows, whatever anyone's role: it's their machine. */
  readonly mayAllow: boolean;
  /** The newest githost-runner githost has heard of; null where it knows of none. */
  readonly newestRunner: Service.RunnerRelease | null;
  /** Its githost-runner can be updated from here now: it can by itself, it's connected, and the viewer added it. */
  readonly canUpdate: boolean;
  /** An install script put its githost-runner there, so it can update itself while it's connected. */
  readonly byScript: boolean;
  /** It was asked to, and hasn't said how that went. */
  readonly updating: boolean;
  /** How the last updates asked for here went, newest first. */
  readonly updates: readonly RunnerUpdate[];
  /** Where its key was last found leaked; it still works. Null: never, or the viewer isn't an owner, who can end it. */
  readonly keyFound: AuthRunner.KeyFound | null;
  /** Work a session's end couldn't push, so it's only on this computer: the newest jobs' word. */
  readonly unsaved: readonly Unsaved[];
  /** What the agents' folders hold; undefined for anyone but whoever added it, and until the computer has said. */
  readonly looked: AgentFolders | undefined;
  /** What it does with workflow jobs, and for which repositories (githost#463). */
  readonly workflows: Omit<RunnerQueueClient.WorkflowsAnswer, "repos"> & {
    readonly repos: readonly OfferedRepo[];
  };
}

/** A repository the computer takes workflow jobs for; `gone` once it was deleted, left for its person to take off. */
export interface OfferedRepo extends RunnerQueueClient.WorkflowRepo {
  readonly gone: boolean;
}

/** The repositories one computer takes workflow jobs for, at most (the queue's MAX_WORKFLOW_REPOS). */
export const MAX_WORKFLOW_REPOS = RunnerQueueClient.MAX_WORKFLOW_REPOS;

/** What an offer gives, said before the yes and beside each repository for as long as it's offered (githost#463). */
export function offerWords(repo: string): string {
  return `Workflows in ${repo} will run on this computer as you. Anyone who can push there can change what they run.`;
}

/** One repository's work left on a computer: whose, and the repository's name or folder. */
export interface Unsaved {
  readonly agent: string;
  readonly repository: string;
}

/**
 * What the newest jobs say wasn't saved as a session ended, by agent and repository: the latest word on
 * each counts. An older job may be off the list, so an empty answer doesn't say everything was saved.
 */
export function unsavedWork(
  jobs: readonly {
    readonly agent: string;
    readonly at: number;
    readonly kept: readonly {
      readonly repo: string;
      readonly repository?: string | undefined;
      readonly result?: string | undefined;
    }[];
  }[],
): Unsaved[] {
  const last = new Map<string, Unsaved & { readonly lost: boolean }>();
  for (const j of jobs.toSorted((a, b) => a.at - b.at))
    for (const k of j.kept)
      last.set(`${j.agent} ${k.repo}`, {
        agent: j.agent,
        repository: k.repository ?? k.repo,
        lost: k.result === "failed" || k.result === "skipped",
      });
  return [...last.values()].flatMap(({ lost, ...u }) => (lost ? [u] : []));
}

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const queueAccess = async (s: Services, on: string | null) => ({
  RunnerQueueDomain: (await s.env()).RunnerQueueDomain,
  token: on ?? undefined,
});

/** A runner's row as the pages show it, before its RunnerQueue's view. */
function runnerOf(
  v: AuthRunner.View,
  owner: string,
  createdBy: string | null,
): Runner {
  return {
    id: v.id,
    name: v.name,
    callsItself: v.callsItself,
    kind: v.kind,
    capacity: v.capacity,
    owner,
    createdAt: v.createdAt,
    createdBy,
    lastUsedAt: v.lastUsedAt,
    online: v.online,
    seenAt: null,
    diskFree: null,
    conditions: [...v.conditions],
    claudeSignedIn: v.claudeSignedIn,
    cannotStart: v.cannotStart,
    runnerVersion: null,
    // As its Account keeps it: the installed one, or the running one where that's all it could say.
    runnerInstalledVersion: v.version,
    claudeCodeVersion: null,
    sessions: [],
    folders: [],
    jobs: [],
  };
}

/** The owner's runners. A revoked runner is gone from the list. */
export async function listRunners(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
): Promise<Runner[]> {
  return (await runnersAndRemoved(s, owner)).runners;
}

/**
 * Where the owner's agents can start: their runners, and the viewer's own codespaces when the owner is the viewer
 * (auth lists those to nobody else). The same one call as listRunners.
 */
export async function listPlaces(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
): Promise<{
  readonly runners: Runner[];
  readonly codespaces: readonly WhereCodespace[];
  /** What a start in any of them would do now; null where they aren't the viewer's. */
  readonly inCodespaces: InCodespaces | null;
}> {
  const { runners, codespaces, inCodespaces } = await runnersAndRemoved(
    s,
    owner,
  );
  return { runners, codespaces, inCodespaces };
}

/** A computer removed lately, and who removed it: its owner, or the computer itself. */
export interface RemovedRunner {
  readonly id: string;
  readonly name: string;
  readonly removedAt: number;
  /**
   * Who removed it: its owner, itself, the end of the token it was added with, or its adder no longer
   * being able to add one (they left the organization, aren't its owner, or their account ended).
   */
  readonly by: "owner" | "self" | "token" | "adder" | "org";
}

/**
 * The owner's runners, and those removed in the last 30 days (auth's REMOVED_SHOWN_MS), newest first:
 * so a computer that took itself off isn't simply gone from its owner's page. One call.
 */
export async function runnersAndRemoved(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
): Promise<{
  readonly runners: Runner[];
  readonly removed: readonly RemovedRunner[];
  /** Who added each of `runners`, by its id: withAdders names them. */
  readonly addedBy: ReadonlyMap<string, number>;
  readonly codespaces: readonly WhereCodespace[];
  /** What a start in any of them would do now; null where they aren't the viewer's. */
  readonly inCodespaces: InCodespaces | null;
}> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth runners");
    return RunnerClient.listRunners(await accountAccess(s, on), {
      accountId: owner.id,
    });
  });
  return {
    // In auth's order, by name then id.
    runners: list.runners
      .filter((r) => r.revokedAt === null)
      .map((r) => runnerOf(r, owner.login, null)),
    addedBy: new Map(list.runners.map((r) => [r.id, r.createdBy])),
    removed: list.removed.flatMap((r) =>
      r.revokedAt === null
        ? []
        : [
            {
              id: r.id,
              name: r.name,
              removedAt: r.revokedAt,
              by: r.revokedBy ?? ("owner" as const),
            },
          ],
    ),
    codespaces: list.codespaces.map((c) => ({
      id: c.id,
      name: c.name,
      displayName: c.displayName,
      capacity: c.capacity,
      standingBy: c.standingBy,
      state: c.state,
      signedIn: c.signedIn,
    })),
    // Of an agent that never ran in one; an agent that did is said by its own place read.
    inCodespaces:
      list.inCodespaces === null
        ? null
        : { ...list.inCodespaces, back: false, left: null },
  };
}

/** The runners with who added each, and the names of `also` with them: the directory's one read, none for nobody. */
export async function withAdders(
  s: Services,
  list: {
    readonly runners: readonly Runner[];
    readonly addedBy: ReadonlyMap<string, number>;
  },
  also: readonly number[] = [],
): Promise<{
  readonly runners: Runner[];
  readonly nameOf: (id: number) => string | null;
  /** How an agent's access ended, so that no token of its works; null where it hasn't, or githost doesn't know. */
  readonly endedOf: (id: number) => "revoked" | "retired" | null;
}> {
  const ids = [...new Set([...list.addedBy.values(), ...also])].slice(
    0,
    MAX_NAMED,
  );
  if (ids.length === 0)
    return {
      runners: [...list.runners],
      nameOf: () => null,
      endedOf: () => null,
    };
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), ids);
  const nameOf = (id: number): string | null =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
  return {
    runners: list.runners.map((r) => {
      const by = list.addedBy.get(r.id);
      return { ...r, createdBy: by === undefined ? null : nameOf(by) };
    }),
    nameOf,
    endedOf: (id) => {
      const agent = named.agents.get(id);
      if (agent === undefined) return null;
      if (agent.retiredAt !== undefined) return "retired";
      return agent.revoked ? "revoked" : null;
    },
  };
}

/** One of the owner's runners with what it last reported; 404 (HttpError) when it isn't theirs. */
export async function loadRunner(
  s: Services,
  owner: Pick<RunnersOwner, "id" | "login">,
  id: string,
): Promise<RunnerPage> {
  const e = await s.env();
  const info = s.signInInfo();
  // Awaited last, after calls that may fail first.
  info.catch(() => undefined);
  const [row, list, view, workflows] = await s.withSeal(async (on) => {
    s.budget.spend("auth runner");
    s.budget.spend("auth runner allowed");
    s.budget.spend("runner queue view");
    s.budget.spend("runner queue workflows");
    return Promise.all([
      RunnerClient.getRunner(
        await accountAccess(s, on),
        {
          accountId: owner.id,
        },
        id,
      ),
      RunnerClient.listAllowed(
        await accountAccess(s, on),
        { accountId: owner.id },
        id,
      ),
      RunnerQueueClient.view(
        { RunnerQueueDomain: e.RunnerQueueDomain, token: on ?? undefined },
        { runnerId: id },
      ),
      RunnerQueueClient.workflowsOf(
        { RunnerQueueDomain: e.RunnerQueueDomain, token: on ?? undefined },
        { runnerId: id },
      ),
    ]);
  });
  if (row.revokedAt !== null || view.runner.ownerId !== owner.id)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  // The list first: its names say who may start agents here. Ids past MAX_NAMED go unnamed.
  const ids = [
    ...new Set([
      row.createdBy,
      ...list.allowed.map((a) => a.allowedId),
      ...view.sessions.map((x) => x.agentId),
      ...view.jobs.flatMap((j) => (j.kind === "workflow" ? [] : [j.agentId])),
    ]),
  ].slice(0, MAX_NAMED);
  // The offered repositories in the same read, to mark one deleted since.
  s.budget.spend("directory names by id");
  const named = await namedByIdsWithRepos(
    await s.directory(),
    ids,
    workflows.repos.map((w) => w.repoId),
  );
  const name = (id: number): string =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? "";
  const creator = name(row.createdBy);
  return {
    ...runnerOf(row, owner.login, creator !== "" ? creator : null),
    allowed: list.allowed.map((a) => ({
      id: a.allowedId,
      login: name(a.allowedId) !== "" ? name(a.allowedId) : null,
      agent: isAgentId(a.allowedId),
      addedAt: a.addedAt,
    })),
    on: list.on,
    mayAllow: list.createdBy === s.viewerId,
    // The page is of use without it.
    newestRunner: await info.then(
      (i) => i.runner,
      () => null,
    ),
    keyFound: row.keyFound,
    workflows: {
      ...workflows,
      repos: workflows.repos.map((w) => ({
        ...w,
        gone: !named.repos.has(w.repoId),
      })),
    },
    unsaved: unsavedWork(
      view.jobs.map((j) => ({
        agent: name(j.agentId),
        at: j.doneAt ?? j.createdAt,
        kept: j.result?.kept ?? [],
      })),
    ),
    online: RunnerQueueClient.isOnline(view, row),
    canUpdate:
      view.runner.canUpdate &&
      RunnerQueueClient.isOnline(view, row) &&
      list.createdBy === s.viewerId,
    byScript: view.runner.canUpdate,
    updating: RunnerQueueClient.isUpdating(
      view.runner.updateAskedAt,
      Date.now(),
    ),
    updates: view.runner.updates,
    seenAt: view.runner.seenAt,
    diskFree: view.runner.diskFree,
    conditions: [...view.runner.conditions],
    claudeSignedIn: view.runner.claudeSignedIn,
    cannotStart: view.runner.cannotStart,
    runnerVersion: view.runner.runnerVersion,
    runnerInstalledVersion: view.runner.runnerInstalledVersion,
    claudeCodeVersion: view.runner.claudeCodeVersion,
    sessions: view.sessions.map((x) => ({
      id: x.id,
      agentId: x.agentId,
      agent: name(x.agentId),
      state: x.state,
      since: x.since,
      why: x.why,
    })),
    folders: view.folders.map((f) => ({
      agent: f.agent,
      bytes: f.bytes,
      at: f.at,
    })),
    looked: view.agentFolders,
    jobs: view.jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      // A workflow job is no agent's: it's its repository's (githost#463).
      agent:
        j.kind === "workflow" ? (j.spec.workflow?.repo ?? "") : name(j.agentId),
      session: j.session,
      state: j.state,
      tries: j.tries,
      createdAt: j.createdAt,
      doneAt: j.doneAt,
      error: j.result?.error ?? null,
    })),
  };
}

const field = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/**
 * Who may start agents on a computer, changed: `allow` adds a login (a person's or an agent's),
 * `disallow` takes an id off, so someone renamed or retired since still comes off; with `stop`, the agents they started
 * there are stopped too, read after they're off, so that one started meanwhile is among them. The flash's words.
 */
async function changeAllowed(
  s: Services,
  owner: RunnersOwner,
  id: string,
  form: FormData,
  change: "added" | "removed",
  stop: boolean,
): Promise<{ done: string } | { failed: string }> {
  const login = field(form, "login").trim().replace(/^@/, "");
  let allowedId = Number(field(form, "allowed"));
  let shown = login;
  if (change === "added") {
    if (login === "")
      return { failed: "Name a person, or an agent as owner/name." };
    const dir = await s.directory();
    s.budget.spend("directory account by login");
    const found = login.includes("/")
      ? (await agentsByLogins(dir, [login])).get(login.toLowerCase())
      : await accountByLogin(dir, login);
    if (found === undefined)
      return { failed: `There's no person or agent called ${login}.` };
    if ("type" in found && found.type === "Organization")
      return {
        failed: `${found.login} is an organization: add its people or its agents by name.`,
      };
    allowedId = found.id;
    shown = found.login;
  } else if (!Number.isSafeInteger(allowedId) || allowedId <= 0)
    return { failed: "That isn't someone on the list." };
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth runner allowed");
    return RunnerClient.changeAllowed(
      await accountAccess(s, on),
      { accountId: owner.id },
      id,
      allowedId,
      change,
    );
  });
  const who = shown !== "" ? shown : "That account";
  // An agent there itself goes on when it's taken off.
  const itself = list.on.some((o) => o.agentId === allowedId);
  if (stop) {
    const agents = TakingOff.idsOf(list.on, allowedId);
    if (agents.length === 0)
      return { done: TakingOff.stoppedWords(who, itself, 0) };
    try {
      const { stopped } = await s.withSeal(async (on) => {
        s.budget.spend("runner queue stop agents");
        return RunnerQueueClient.stopAgents(
          await queueAccess(s, on),
          { runnerId: id },
          { agents },
        );
      });
      return { done: TakingOff.stoppedWords(who, itself, stopped) };
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return {
        failed: `${TakingOff.offWords(who, itself)} But the agents ${itself ? "it" : "they"} started weren't stopped, and still run. Stop each from its own page: they're under Sessions, below.`,
      };
    }
  }
  return {
    done:
      change === "added"
        ? `${who} can start agents on this computer.`
        : TakingOff.offWords(who, itself),
  };
}

/** A repository's `owner/name` as someone typed it: a link's path or a leading @ is let go. */
function repoNameOf(v: string): { owner: string; name: string } | null {
  const m =
    /^@?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
      v.trim().replace(/^https?:\/\/[^/]+\//, ""),
    );
  return m === null ? null : { owner: m[1]!, name: m[2]! };
}

/**
 * The computer's Workflows section's writes (githost#463): offer a repository (`workflows-offer`,
 * `repo` as owner/name), or take a repository off (`workflows-withdraw`). An offer is written to the
 * repository's list first and the computer's queue second, and taking off the other way round, so a
 * change half done leaves the computer refusing. The repository decides whether this person may offer
 * it (an admin, as a person on a full credential), the queue whether the computer is theirs or their organization's, and this that they're
 * who added it.
 */
async function workflowsPost(
  s: Services,
  owner: RunnersOwner,
  id: string,
  action: string,
  form: FormData,
): Promise<{ done: string } | { failed: string }> {
  const ref = { runnerId: id };
  if (action === "workflows-withdraw") {
    const repoId = Number(field(form, "repoId"));
    if (!Number.isSafeInteger(repoId) || repoId <= 0)
      return { failed: "That isn't a repository on the list." };
    const shown =
      field(form, "repo") !== "" ? field(form, "repo") : "That repository";
    await s.withSeal(async (on) => {
      s.budget.spend("runner queue workflows withdraw");
      return RunnerQueueClient.withdrawWorkflows(
        await queueAccess(s, on),
        ref,
        repoId,
      );
    });
    // The computer's own side is done: it takes no more and stops what's running. The repository's list
    // follows when this person administers it, and otherwise at the next job it tries to send here.
    await onRepo(s, "repo ci computers withdraw", (a) =>
      CiComputersClient.withdraw(a, { repoId }, id),
    ).catch((e: unknown) => {
      if (!(e instanceof HttpError) || (e.status !== 403 && e.status !== 404))
        throw e;
    });
    return {
      done: `Workflows in ${shown} no longer run on this computer.`,
    };
  }
  // An offer: what the computer is comes from its own queue, never the form.
  // Whoever added it offers it, and no other owner of its organization: jobs run there as them.
  const [workflows, { createdBy }] = await s.withSeal(async (on) => {
    s.budget.spend("runner queue workflows");
    s.budget.spend("auth runner allowed");
    return Promise.all([
      RunnerQueueClient.workflowsOf(await queueAccess(s, on), ref),
      RunnerClient.listAllowed(
        await accountAccess(s, on),
        { accountId: owner.id },
        id,
      ),
    ]);
  });
  if (createdBy !== s.viewerId)
    return {
      failed:
        "Only whoever added this computer can offer it for workflows: jobs run there as them.",
    };
  if (workflows.refused !== null)
    return {
      failed: `This computer can't take workflow jobs: ${workflows.refused}`,
    };
  if (workflows.os === null || workflows.arch === null)
    return {
      failed:
        "This computer hasn't said what system it runs yet. Start githost-runner on it, and try again once it's online.",
    };
  const asked = repoNameOf(field(form, "repo"));
  if (asked === null) return { failed: "Name a repository as owner/name." };
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), asked.owner, asked.name);
  const unseen = {
    failed: `There's no repository called ${asked.owner}/${asked.name} that you can see.`,
  };
  if (found === undefined) return unseen;
  const repoId = found.id;
  const fullName = `${found.owner}/${found.name}`;
  const { os, arch } = workflows;
  try {
    await onRepo(s, "repo ci computers offer", (a) =>
      CiComputersClient.offer(
        a,
        { repoId },
        {
          runnerId: id,
          ownerId: owner.id,
          name: workflows.name,
          os,
          arch,
        },
      ),
    );
  } catch (e) {
    // One that's there and isn't theirs to see is answered as one that isn't there.
    if (e instanceof HttpError && e.status === 404) return unseen;
    throw e;
  }
  await s.withSeal(async (on) => {
    s.budget.spend("runner queue workflows offer");
    return RunnerQueueClient.offerWorkflows(await queueAccess(s, on), ref, {
      repoId,
      fullName,
    });
  });
  return {
    done: `Workflows in ${fullName} that ask for self-hosted run on this computer.`,
  };
}

/**
 * Settings → Computers' writes: a code to add a computer (`join`), a name for one (`rename`), allow, disallow, remove. A redirect
 * back with a flash, or, for a code, the code to show once in this response (never in a URL).
 * auth decides who may: a refusal comes back as the page's flash, a 5xx throws.
 */
export async function runnersPost(
  s: Services,
  owner: RunnersOwner,
  list: string,
  form: FormData,
): Promise<{ redirect: string } | { made: JoinMade } | { formError: string }> {
  const action = field(form, "action");
  const ref = { accountId: owner.id };
  const back = (path: string, q: Record<string, string>) => ({
    redirect: `${path}?${new URLSearchParams(q)}`,
  });
  try {
    if (action === "join") {
      // A code for one computer, shown in this response only: never in a URL.
      return { made: await makeJoin(s, owner.id) };
    }
    const id = field(form, "id");
    if (
      action === "allow" ||
      action === "disallow" ||
      action === "disallow-stop"
    ) {
      const r = await changeAllowed(
        s,
        owner,
        id,
        form,
        action === "allow" ? "added" : "removed",
        action === "disallow-stop",
      );
      return back(`${list}/${encodeURIComponent(id)}`, r);
    }
    if (action.startsWith("workflows-")) {
      const r = await workflowsPost(s, owner, id, action, form);
      return back(`${list}/${encodeURIComponent(id)}`, r);
    }
    if (action === "rename") {
      const { name } = await s.withSeal(async (on) => {
        s.budget.spend("auth rename runner");
        return RunnerClient.renameRunner(
          await accountAccess(s, on),
          ref,
          id,
          field(form, "name"),
        );
      });
      return back(`${list}/${encodeURIComponent(id)}`, {
        done: `This computer is called “${name}” on githost.`,
      });
    }
    if (action === "update") {
      await s.withSeal(async (on) => {
        s.budget.spend("auth update runner");
        return RunnerClient.updateRunner(await accountAccess(s, on), ref, id);
      });
      // The page says how it goes, so there's no flash to say it as well.
      return { redirect: `${list}/${encodeURIComponent(id)}#update` };
    }
    if (action === "stop-sessions") {
      // Said as what was asked, not how it stands: the page below follows the sessions, and this line stays as it is.
      // Removing a computer asks this first (githost#245): each session stops as its agent's own stop
      // would, its work pushed, and the person comes back to Remove, still there.
      const { stopped } = await s.withSeal(async (on) => {
        s.budget.spend("runner queue stop sessions");
        return RunnerQueueClient.stopSessions(await queueAccess(s, on), {
          runnerId: id,
        });
      });
      const name =
        field(form, "name") !== "" ? field(form, "name") : "the computer";
      const q = new URLSearchParams({
        confirm: "remove",
        done:
          stopped === 0
            ? `Nothing on ${name} was left to stop.`
            : stopped === 1
              ? `The session on ${name} was asked to stop, and pushes its work first. When it has ended, you can remove ${name} below.`
              : `The ${String(stopped)} sessions on ${name} were asked to stop, and push their work first. When they've ended, you can remove ${name} below.`,
      });
      return { redirect: `${list}/${encodeURIComponent(id)}?${q}#remove` };
    }
    if (action === "remove") {
      const name =
        field(form, "name") !== "" ? field(form, "name") : "the runner";
      await s.withSeal(async (on) => {
        s.budget.spend("auth remove runner");
        return RunnerClient.removeRunner(await accountAccess(s, on), ref, id);
      });
      // Its queue refuses new jobs and the runner takes nothing more, even on a seal minted before.
      await s.withSeal(async (on) => {
        s.budget.spend("runner queue revoke");
        return RunnerQueueClient.revoke(await queueAccess(s, on), {
          runnerId: id,
        });
      });
      return back(list, {
        done: `${name} is removed. Its credential no longer works.`,
      });
    }
    return { formError: "Nothing to do." };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (action === "join") return { formError: e.message };
    if (action === "rename" || action === "update")
      return back(`${list}/${encodeURIComponent(field(form, "id"))}`, {
        failed: e.message,
      });
    const at =
      action === "allow" ||
      action === "disallow" ||
      action === "disallow-stop" ||
      action === "stop-sessions" ||
      action.startsWith("workflows-")
        ? `${list}/${encodeURIComponent(field(form, "id"))}`
        : list;
    return back(at, { failed: `That didn't work: ${e.message}.` });
  }
}

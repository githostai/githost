// The steps of starting a program (githost/program#191), on the viewer's own seal: each is asked of the object
// that decides it, so the page has no authority of its own. The person's Account keeps the plan as they
// pressed it and each thing made, so a start that stopped partway goes on from there.
//
// What makes a second press safe where an answer was lost:
// - the repository: its name is taken, and it's this start's if it's the owner's, made since the press, as
//   visible as the plan says, and empty;
// - the files: each only where none is, and the same commit again answers `already`; in a repository this start made,
//   files that are there are its own;
// - the issue: one with the same title and words, by the same person, opened since the press;
// - the lead: its name is taken, and it's this start's if it was made since the press by this person with
//   this grant and budget, and has never had a session;
// - its access and place are puts, and a start asked again answers the session it made, or finds it when it's over.
// Recording each one renews the hold. A request that has lost it stops there.
//
// Bounds, in subrequests: programPlaces 2; ownersHere 2; readTarget 3; startProgram 13 at most in a new
// repository on a first press (the press, the repository, the commit, the issue and its mentions 2, the lead, its access,
// place and start, and 5 records), and never more on a later one: it skips what's made, and looks up
// at most what one lost answer left (the repository 2, the issue 1, or the lead 5).

import * as AgentsClient from "@githost/auth/agents-client";
import * as BudgetClient from "@githost/auth/budget-client";
import * as PlaceClient from "@githost/auth/place-client";
import type * as Proposal from "@githost/auth/proposal";
import * as ProposalClient from "@githost/auth/proposal-client";
import * as SessionClient from "@githost/auth/session-client";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CommitsClient from "@githost/repo/commits-client";
import * as IssuesClient from "@githost/repo/issues-client";
import * as ReadsClient from "@githost/repo/reads";
import * as RepoClient from "@githost/repo/repo-client";
import * as RepoService from "@githost/repo/repo-service-client";
import * as StartsClient from "@githost/repo/starts-client";
import * as Tenant from "@githost/repo/tenant";
import { ApiError } from "../api-error";
import { onRepo } from "../repo/collab";
import { openIssue } from "../repo/collab-writes";
import type { Services } from "../services/request";
import type { Runner } from "../sessions";
import {
  AGENTS_FILE,
  agentsFile,
  firstMessage,
  LEAD_ROLE,
  ROLE_FILES,
  titleFrom,
  type RoleFile,
} from "../start-program";
import type { ClaudeHere } from "../where";
import { myOrgs } from "./orgs";
import { listRunners } from "./runners";
import { agentNamed, onAccount } from "./sessions";
import { amountWords, claudeHere } from "./start";
import {
  leadGiven,
  leadIsThisStart,
  repositoryIsThisStart,
} from "./this-start";

/** Whom a program may belong to: the person, or an organization they own. */
export interface ProgramOwner {
  readonly id: number;
  readonly login: string;
  readonly org: boolean;
}

/** The person first, then the organizations they own (2 calls). */
export async function ownersHere(
  s: Services,
  me: { readonly id: number; readonly login: string },
): Promise<ProgramOwner[]> {
  const orgs = await myOrgs(s);
  return [
    { ...me, org: false },
    ...orgs
      .filter((o) => o.role === "owner")
      .map((o) => ({ id: o.id, login: o.org, org: true })),
  ];
}

/** What says where an owner's next agent could run (2 calls). */
export async function programPlaces(
  s: Services,
  owner: ProgramOwner,
): Promise<{
  readonly claude: ClaudeHere | null;
  readonly runners: readonly Runner[];
}> {
  const [claude, runners] = await Promise.all([
    claudeHere(s, owner.id, "new"),
    listRunners(s, owner),
  ]);
  return { claude, runners };
}

/** A repository somebody has already, and which of the start's files it's missing. */
export interface Target {
  readonly repoId: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly name: string;
  readonly visibility: "private" | "public";
  readonly archived: boolean;
  /** Its roles folder, named by its .githost/config, else `roles`. */
  readonly folder: string;
  /** The files a start would write. */
  readonly missing: readonly string[];
  /** Those it leaves as they are. */
  readonly there: readonly string[];
}

/** The start's files, where the roles are kept in `folder`. */
export const filesIn = (folder: string): string[] => [
  AGENTS_FILE,
  ...ROLE_FILES.map((r) => `${folder}/${r}.md`),
];

/** `owner/name` as the viewer reads it (3 calls); null when there's none they can read. */
export async function readTarget(
  s: Services,
  full: string,
): Promise<Target | null> {
  const [owner = "", name = ""] = full.split("/");
  const { found } = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [{ owner, name }] });
  });
  const r = found[0]?.repo;
  if (r === undefined) return null;
  const here = `${r.ownerLogin}/${r.name}`;
  const code = await s.code();
  const [roles, root] = await Promise.all([
    onRepo(s, "repo roles", (a) => StartsClient.listRoles(a, r.repoId)),
    code.tree(here, { path: "" }).catch((e: unknown) => {
      // Nothing in it yet.
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
  ]);
  const has = new Set<string>([
    ...(root?.entries.some((x) => x.name === AGENTS_FILE) === true
      ? [AGENTS_FILE]
      : []),
    ...roles.roles.map((x) => `${roles.folder}/${x.role}.md`),
  ]);
  const files = filesIn(roles.folder);
  return {
    repoId: r.repoId,
    ownerId: r.ownerId,
    owner: r.ownerLogin,
    name: r.name,
    visibility: r.visibility === "public" ? "public" : "private",
    archived: r.archived,
    folder: roles.folder,
    missing: files.filter((f) => !has.has(f)),
    there: files.filter((f) => has.has(f)),
  };
}

/** Which part of the form a refusal is about. */
export type StartedAt = "name" | "lead" | "files" | "form";

/** Where a press got to. */
export type ProgramOutcome =
  | { readonly kind: "started"; readonly id: string }
  /** The first part is made, and is let go: the page after Start makes the rest (`part: "lead"`). */
  | { readonly kind: "more"; readonly id: string }
  /** Another press of theirs is taking the steps now. */
  | { readonly kind: "going"; readonly id: string }
  /** It stopped: why, about what, and what's made already. */
  | {
      readonly kind: "stopped";
      readonly why: string;
      readonly at: StartedAt;
      readonly proposal: Proposal.View;
    };

/** A step that can't go on: words for the person, and what they're about. */
class Stop extends Error {
  readonly at: StartedAt;
  constructor(at: StartedAt, why: string) {
    super(why);
    this.at = at;
  }
}

/** A refusal's own words, as the start of a sentence: GitHub's 422s keep why in their first error. */
const whyOf = (e: HttpError): string =>
  (e.errors?.[0]?.message ?? e.message).replace(/\.$/, "");

const micro = (n: number): string => amountWords(n / 1_000_000);

/** Proposal `id` as its person's Account keeps it (1 call); null where there's none. */
export async function readProposal(
  s: Services,
  id: string,
): Promise<Proposal.View | null> {
  if (s.viewerId === null) return null;
  const person = { accountId: s.viewerId };
  try {
    return await onAccount(s, "auth proposal", (a) =>
      ProposalClient.getProposal(a, person, id),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

/** A press: `plan` as the page showed it, over the proposal's `version` when a chat wrote it. */
export async function startProgram(
  s: Services,
  of: {
    readonly id: string;
    readonly me: { readonly id: number; readonly login: string };
    readonly plan: Proposal.Plan;
    readonly version: number | null;
    /** The role files' text, by name. */
    readonly roles: Readonly<Record<RoleFile, string>>;
    /** It was pressed before, so something may be made that nothing here recorded. */
    readonly again: boolean;
    /**
     * Which request this is. A press is two, so neither comes near a request's limits: "words" makes the repository, its
     * files and the issue, and lets go; "lead" (the page after Start, sent there at once) makes the lead and starts it.
     */
    readonly part: "words" | "lead";
  },
): Promise<ProgramOutcome> {
  const { id, me, plan, again } = of;
  const person = { accountId: me.id };
  const pressed = await onAccount(s, "auth press proposal", (a) =>
    ProposalClient.pressProposal(a, person, id, {
      plan,
      version: of.version,
    }),
  );
  if (pressed.hold === null)
    return {
      kind: pressed.proposal.state === "started" ? "started" : "going",
      id,
    };
  const { hold } = pressed;
  let proposal = pressed.proposal;
  const since = proposal.pressedAt ?? proposal.createdAt;
  // Each thing is written down before the next is made, so an answer lost earlier is about the first one missing, and only that
  // one can be there without its record.
  const had = proposal.made;

  /** Written down, which renews the hold; what's kept has to be what was just made. */
  const record = async (
    made: Proposal.Made,
    end: Proposal.MadeBody["end"] = null,
  ): Promise<void> => {
    proposal = await onAccount(s, "auth record start", (a) =>
      ProposalClient.madeProposal(a, person, id, { hold, made, end }),
    );
    for (const k of Object.keys(made) as (keyof Proposal.Made)[])
      if (proposal.made[k] !== made[k])
        throw new Stop(
          "form",
          "Another press of yours is starting this. Look again in a moment",
        );
  };

  const { repository: repo } = plan;
  const full = `${repo.owner}/${repo.name}`;
  try {
    if (of.part === "lead" && proposal.made.issue === undefined)
      throw new Stop(
        "form",
        "This start hasn't made its repository and issue yet. Press Start on its page and it goes on from there",
      );
    let { repoId } = proposal.made;
    if (repoId === undefined) {
      repoId = repo.repoId ?? (await makeRepository(s, plan, again, since));
      // One they had already is written down with its files.
      if (repo.repoId === null) await record({ repoId });
    }
    const at = { repoId, full };
    if (proposal.made.commit === undefined)
      await record({
        repoId,
        commit: await writeFiles(s, at, plan, me.login, of.roles, again),
      });
    let { issue } = proposal.made;
    if (issue === undefined) {
      issue = await makeIssue(
        s,
        at,
        plan,
        me.id,
        again && had.commit !== undefined,
        since,
      );
      // The first part's last record lets go too.
      if (of.part === "words") {
        await record({ issue }, "stopped");
        return { kind: "more", id };
      }
      await record({ issue });
    }
    if (of.part === "words") {
      await letGo(s, person, id, hold);
      return { kind: "more", id };
    }
    let { agentId } = proposal.made;
    // A lead an earlier press made may lack its role: giving it again is the same role, so it's given where unsure.
    let given = false;
    if (agentId === undefined) {
      ({ agentId, given } = await makeLead(
        s,
        plan,
        repoId,
        me.id,
        again && had.issue !== undefined,
        since,
      ));
      await record({ agentId });
    }
    const lead = { accountId: agentId };
    const settled = await Promise.allSettled([
      given
        ? Promise.resolve()
        : s.withSeal(async (on) => {
            s.budget.spend("tenant put access");
            return Tenant.putAccess(
              {
                TenantDomain: (await s.env()).TenantDomain,
                token: on ?? undefined,
              },
              { tenantId: repo.ownerId },
              at.repoId,
              lead.accountId,
              { role: "write" },
            );
          }),
      onAccount(s, "auth choose place", (a) =>
        PlaceClient.set(
          a,
          { accountId: repo.ownerId },
          lead.accountId,
          plan.place,
        ),
      ),
    ]);
    for (const r of settled) if (r.status === "rejected") throw r.reason;
    // A lead an earlier press recorded may have been started by it too, its answer lost: startSession answers the same
    // session only while that one lives, so one that's over would be started on the same words again.
    if (again && had.agentId !== undefined) {
      const { sessions } = await onAccount(s, "auth sessions", (a) =>
        SessionClient.listSessions(a, lead, { before: null, limit: 1 }),
      );
      const before = sessions[0];
      if (before !== undefined) {
        await record({ sessionId: before.id }, "done");
        return { kind: "started", id };
      }
    }
    const started = await onAccount(s, "auth start session", (a) =>
      SessionClient.startSession(a, lead, {
        // Where it runs was just chosen for it.
        runner: null,
        goal: { repo: full, number: issue },
        message: firstMessage({
          person: `@${me.login}`,
          issue: `${full}#${String(issue)}`,
          amount: micro(plan.budget),
          understood: plan.understood ?? "",
          // Files to write and none written: they were an earlier press's (writeFiles).
          older: proposal.made.commit === "none" && plan.files.length > 0,
        }),
        role: { program: full, role: LEAD_ROLE },
        fresh: false,
        resume: false,
      }),
    );
    await record({ sessionId: started.id }, "done");
    return { kind: "started", id };
  } catch (e) {
    // Another request has the steps now: this one leaves them alone.
    if (e instanceof HttpError && e.type === "not-held")
      return { kind: "going", id };
    const refused = e instanceof HttpError && e.status < 500;
    // Let go, so pressing again goes on at once; when that fails too, the hold ends by itself.
    await letGo(s, person, id, hold)
      .then((p) => {
        proposal = p;
      })
      .catch(() => undefined);
    if (e instanceof Stop)
      return { kind: "stopped", why: `${e.message}.`, at: e.at, proposal };
    if (!refused) console.error("start program: a step failed", e);
    return {
      kind: "stopped",
      why: refused
        ? `${whyOf(e)}.`
        : "githost couldn't finish just now. Press Start again and it goes on from here.",
      at: "form",
      proposal,
    };
  }
}

/** Lets go of the hold without recording anything (1 call). */
const letGo = (
  s: Services,
  person: { readonly accountId: number },
  id: string,
  hold: string,
): Promise<Proposal.View> =>
  onAccount(s, "auth record start", (a) =>
    ProposalClient.madeProposal(a, person, id, {
      hold,
      made: {},
      end: "stopped",
    }),
  );

/** The repository made, or the one a press whose answer was lost made. */
async function makeRepository(
  s: Services,
  plan: Proposal.Plan,
  again: boolean,
  since: number,
): Promise<number> {
  const { repository: repo } = plan;
  try {
    const made = await s.withSeal(async (on) => {
      s.budget.spend("repo create");
      return RepoService.createRepo(
        {
          RepoService: (await s.env()).RepoService,
          token: await s.claimOn("repo", "create", on),
        },
        {
          owner: { id: repo.ownerId },
          name: repo.name,
          visibility: repo.visibility,
          description: titleFrom(plan.words),
        },
      );
    });
    return made.repoId;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const full = `${repo.owner}/${repo.name}`;
    if (again && e.status === 422) {
      s.budget.spend("directory repo by name");
      const held = await repoByName(await s.directory(), repo.owner, repo.name);
      if (held !== undefined && held.ownerId === repo.ownerId) {
        const v = await onRepo(s, "repo view", (a) =>
          RepoClient.get(a, held.id),
        );
        if (repositoryIsThisStart(v, repo.visibility, since)) return held.id;
      }
    }
    throw new Stop("name", `${full} can't be made: ${whyOf(e)}`);
  }
}

/** The files committed where there are none, in one commit; "none" when they're all there. */
async function writeFiles(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  plan: Proposal.Plan,
  login: string,
  roles: Readonly<Record<RoleFile, string>>,
  again: boolean,
): Promise<string> {
  if (plan.files.length === 0) return "none";
  const text = (path: string): string => {
    if (path === AGENTS_FILE)
      return agentsFile({
        name: plan.repository.name,
        person: login,
        words: plan.words,
        understood: plan.understood ?? "",
      });
    const role = ROLE_FILES.find((r) => path.endsWith(`/${r}.md`));
    if (role === undefined) throw new Error(`no text for ${path}`);
    return roles[role];
  };
  try {
    const made = await onRepo(s, "repo commit files", (a) =>
      CommitsClient.commitFiles(a, repo.repoId, {
        message: "Start a program: what it's for, and how its agents work",
        // null: only where no file is, checked as it's committed.
        edits: plan.files.map((path) => ({
          path,
          content: text(path),
          base: null,
        })),
      }),
    );
    return made.commit;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // In a repository this start made, files with other text are an earlier press's: its answer was lost, and
    // the words were changed since. They stay as they are, and the start goes on: the issue has the words as they are
    // now, and AGENTS.md says that what's on the issues comes before it.
    if (again && plan.repository.repoId === null && e.type === "changed")
      return "none";
    if (e.code === "branch_protected")
      throw new Stop(
        "files",
        `The files couldn't be added to ${repo.full}, because its default branch takes changes only by pull request. Let yourself commit to it under Settings \u203a Branches, or add the files by pull request, then press Start again`,
      );
    throw new Stop(
      "files",
      `The files couldn't be added to ${repo.full}: ${whyOf(e)}`,
    );
  }
}

/** Their words as an issue, or the one a press whose answer was lost opened. */
async function makeIssue(
  s: Services,
  repo: { readonly repoId: number; readonly full: string },
  plan: Proposal.Plan,
  personId: number,
  again: boolean,
  since: number,
): Promise<number> {
  const title = titleFrom(plan.words);
  if (again) {
    const { items } = await onRepo(s, "repo issues", (a) =>
      IssuesClient.list(a, repo.repoId, {
        author: personId,
        state: "all",
        sort: "created",
        direction: "desc",
        limit: 20,
      }),
    );
    const held = items.find(
      (i) => i.title === title && i.body === plan.words && i.createdAt >= since,
    );
    if (held !== undefined) return held.number;
  }
  return openIssue(s, repo, {
    title,
    body: plan.words,
    labels: [],
    assignees: [],
    milestone: undefined,
    type: undefined,
  });
}

/** A lead made, and whether it was given its role on the repository as it was made. */
interface LeadMade {
  readonly agentId: number;
  /**
   * False where it wasn't (`notGiven`), for an organization's repository (its role comes later, from the organization's
   * Tenant), or where an earlier press made it and nobody here knows.
   */
  readonly given: boolean;
}

/**
 * The lead, with its budget, grant and role on the repository in the same act (naming a repository in its grant gives it
 * one, githost#648), or the one a press whose answer was lost made.
 */
async function makeLead(
  s: Services,
  plan: Proposal.Plan,
  repoId: number,
  makerId: number,
  again: boolean,
  since: number,
): Promise<LeadMade> {
  const owner = { accountId: plan.repository.ownerId };
  try {
    const made = await onAccount(s, "auth create agent", (a) =>
      AgentsClient.createAgentWithoutToken(a, owner, {
        name: plan.lead,
        displayName: null,
        budget: plan.budget,
        given: leadGiven(repoId),
        models: null,
        effort: null,
        mayStart: true,
        // None chosen here: it has those for all its person's agents, and more are given on its page.
        secrets: [],
      }),
    );
    return {
      agentId: made.agent.accountId,
      // An organization's own lead gets its role when the organization's Tenant hears its grant, later and
      // unannounced: the press gives it now, as for one the making refused.
      given:
        plan.repository.ownerId === makerId &&
        made.notGiven !== "all" &&
        !made.notGiven.includes(repoId),
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const login = `${plan.repository.owner}/${plan.lead}`;
    if (e.type === "already_exists") {
      const held = again
        ? await leadMade(s, login, plan, repoId, makerId, since)
        : null;
      if (held !== null) return { agentId: held, given: false };
      throw new Stop(
        "lead",
        `There's an agent named ${login} already. Give this one another name`,
      );
    }
    throw new Stop("lead", `${login} can't be made: ${whyOf(e)}`);
  }
}

/** The agent `login`, when it can only be this start's (5 calls); null when it's another. */
async function leadMade(
  s: Services,
  login: string,
  plan: Proposal.Plan,
  repoId: number,
  makerId: number,
  since: number,
): Promise<number | null> {
  const agent = await agentNamed(s, login).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  });
  if (agent === null || (agent.createdAt ?? 0) < since) return null;
  const ref = { accountId: agent.id };
  const [tree, starts, budget, sessions] = await Promise.all([
    onAccount(s, "auth agent tree", (a) => AgentsClient.getTree(a, ref)),
    onAccount(s, "auth starts", (a) => AgentsClient.getStarts(a, ref)),
    onAccount(s, "auth budget", (a) =>
      BudgetClient.getBudget(a, ref, { before: null, limit: 0 }),
    ),
    onAccount(s, "auth sessions", (a) =>
      SessionClient.listSessions(a, ref, { before: null, limit: 1 }),
    ),
  ]);
  return leadIsThisStart(
    {
      createdAt: agent.createdAt ?? 0,
      creatorId: tree.creatorId,
      limited:
        !starts.mayStart || starts.models !== null || starts.effort !== null,
      budget: budget.state.budget,
      sessions: sessions.sessions.length,
    },
    { since, makerId, budget: plan.budget },
  )
    ? agent.id
    : null;
}

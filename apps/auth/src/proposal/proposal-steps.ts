// A program's start, step by step (githost/program#191), on the queue of the person who pressed it. Nobody
// has to stay on the page: the press keeps the plan and queues the first step, and each step queues the next.
//   repository  made, unless it's one they have (1; and 1 to find a free name, where githost's own is taken)
//   files       AGENTS.md and the roles, committed where there are none (1)
//   pull        or, where the default branch takes changes only by pull request, opened as one (1)
//   merged      then read now and then until somebody merges it: a start never does (1)
//   issue       their words, as they said them (whom they name 1, the issue 1)
//   lead        the agent, its budget and place, at the repository's owner (1; and 1 to find a free name, as above)
//   role        the lead's, on the repository (1)
//   assigned    the issue, to the lead, by its person: what they write there is for the lead (1)
//   session     its first, at the lead (1)
//
// Each is asked on S(auth, "program") acting for the person, at the object that decides it, which judges them
// as they stand then: a start does nothing its person couldn't do by hand. Its audit entries join the press's act.
//
// A step is written down as it's first asked (`trying`) and what it made as it's answered, so one run again
// makes nothing twice:
// - the repository: RepoService answers the one the same press made, by the act in its audit log;
// - the files: each only where none is, and the same commit again is answered as made;
// - the issue: the Repo answers the one with the same words by the same person since the step was first asked;
// - the lead: its owner's object answers the one with the same maker, role and budget since then;
// - its role, its place and the issue being its own are puts, and its session is kept at the lead by this start's id.
//
// A refusal stops the start, with why, for its person to put right and press again. Anything else is tried
// again, further apart each time, and stops it too once it has failed for a few minutes.
import { failureLine } from "@githost/lib/failure-line";
import {
  accountsByLoginsQuery,
  agentsByLoginsQuery,
  batch,
  heldNames,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { candidates } from "@githost/lib/text-names";
import * as CommitsClient from "@githost/repo/commits-client";
import * as IssuesClient from "@githost/repo/issues-client";
import * as RepoService from "@githost/repo/repo-service-client";
import * as StartsClient from "@githost/repo/starts-client";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as SessionClient from "../session/session-client.ts";
import { signService } from "../sign.ts";
import * as ProposalClient from "./proposal-client.ts";
import {
  leadFor,
  leadsAfter,
  nameFrom,
  namesAfter,
} from "./proposal-defaults.ts";
import { ROLES } from "./proposal-roles.ts";
import * as ProposalSql from "./proposal-sql.ts";
import type * as Proposal from "./proposal.ts";
import {
  AGENTS_FILE,
  agentsFile,
  firstMessage,
  LEAD_ROLE,
  pullWords,
  ROLE_FILES,
  titleFrom,
} from "./proposal-words.ts";

const MINUTE = 60_000;

/** The start's next step. `act`: the press it follows from, so one left from an earlier press does nothing. */
interface ProposalMessage {
  readonly type: "proposal/step";
  readonly id: string;
  readonly act: string;
  /** The failures in a row before it, which set the wait after another. */
  readonly attempt: number;
}

/**
 * How long until its pull request is read again, by how long it has waited: soon while somebody may be merging it, and
 * hourly once it's a review that takes days. A page open on the start asks sooner (proposal-ops.ts press).
 */
const askAgainMs = (waited: number): number =>
  waited < 10 * MINUTE
    ? MINUTE
    : waited < 24 * 60 * MINUTE
      ? 5 * MINUTE
      : 60 * MINUTE;
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 60_000;
/** Tries of one step before the start stops: about four minutes of them, while somebody may be watching. */
const ATTEMPTS = 9;
/** The most subrequests one step makes: the issue's, which looks up whom it names first, or a name's. */
const STEP_COST = 2;
/**
 * How much earlier than its step was first asked an issue or a lead may say it was made: another object's clock can
 * be behind this one's. Whatever else has to match is the person's own either way.
 */
const CLOCKS_MS = 60_000;

/** A step that can't go on: words for the person, and what they're about. */
class Refused extends Error {
  override readonly name = "Refused";
  readonly at: Proposal.StoppedAt;
  constructor(at: Proposal.StoppedAt, why: string) {
    super(why);
    this.at = at;
  }
}

/** One that may answer another time: nothing here refused anything. */
const passing = (error: unknown): boolean =>
  !(error instanceof HttpError) ||
  error.status >= 500 ||
  error.status === 408 ||
  error.status === 429;

/** A refusal's own words, as the start of a sentence: GitHub's 422s keep why in their first error. */
const whyOf = (e: HttpError): string =>
  (e.errors?.[0]?.message ?? e.message).replace(/\.$/, "");

const FILES_MESSAGE = "Start a program: what it's for, and how its agents work";

/** Micro-dollars as a person reads them: "$20", "$12.50". */
function amountWords(micro: number): string {
  const usd = micro / 1_000_000;
  return "$" + (Number.isInteger(usd) ? String(usd) : usd.toFixed(2));
}

/** A start under way, as its row has it now. */
interface Going {
  readonly id: string;
  readonly plan: Proposal.Plan;
  readonly made: Proposal.Made;
  readonly start: Proposal.Start;
}

/** Queue a step. Call it in the transaction of what it follows from. */
function queue(
  context: Account.Context,
  step: Omit<ProposalMessage, "type">,
  at: number,
): void {
  QueueSql.enqueue<ProposalMessage>(
    context.sql,
    { type: "proposal/step", ...step },
    // Its person is looking at the page.
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/** Run the step a waiting start has queued now, not when it was due. The same message, so there's still one. */
function askNow(
  context: Account.Context,
  { id, act }: Pick<ProposalMessage, "id" | "act">,
): void {
  QueueSql.ensure<ProposalMessage>(
    context.sql,
    { type: "proposal/step", id, act, attempt: 0 },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
  );
}

/** The start this message carries on; undefined when it's over, or another press took it on. */
function goingOn(
  context: Account.Context,
  message: ProposalMessage,
): Going | undefined {
  const { sql, entity } = context;
  const p = ProposalSql.select(sql, entity.accountId, message.id);
  const start = ProposalSql.selectStart(sql, entity.accountId, message.id);
  return p === undefined ||
    p.plan === null ||
    p.stopped !== null ||
    p.doneAt !== null ||
    start?.cause.act !== message.act
    ? undefined
    : { id: p.id, plan: p.plan, made: p.made, start };
}

/** proposal/step: one step, and its successor while anything is owed. Never throws. */
async function step(
  context: Account.Context,
  message: ProposalMessage,
): Promise<void> {
  const going = goingOn(context, message);
  if (going === undefined) return;
  const { accountId } = context.entity;
  const { id, act, attempt } = message;
  try {
    // Their access ended since the press: nothing more is made in their name.
    if (context.entity.revokedAt !== null)
      throw new Refused("form", "Your account can't start anything now");
    const made = await next(context, going);
    if ("plan" in made) {
      context.storage.transactionSync(() => {
        ProposalSql.replan(context.sql, accountId, id, made.plan);
        queue(context, { id, act, attempt: 0 }, Date.now());
      });
      return;
    }
    if ("waited" in made) {
      context.storage.transactionSync(() => {
        const now = Date.now();
        ProposalSql.keep(context.sql, accountId, id, now);
        const again = now + askAgainMs(made.waited);
        queue(context, { id, act, attempt: 0 }, again);
      });
      return;
    }
    context.storage.transactionSync(() => {
      const now = Date.now();
      ProposalSql.record(
        context.sql,
        accountId,
        id,
        { ...going.made, ...made },
        now,
      );
      if (made.sessionId === undefined)
        queue(context, { id, act, attempt: 0 }, now);
    });
  } catch (error) {
    if (error instanceof Refused || !passing(error)) {
      const at = error instanceof Refused ? error.at : "form";
      const why =
        error instanceof HttpError
          ? whyOf(error)
          : error instanceof Error
            ? error.message
            : String(error);
      ProposalSql.stop(
        context.sql,
        accountId,
        id,
        { at, why: why + "." },
        true,
      );
      return;
    }
    console.error(
      failureLine(
        `proposal/step a${String(accountId)} ${id} (attempt ${String(attempt + 1)})`,
        error,
      ),
    );
    if (attempt + 1 >= ATTEMPTS) {
      ProposalSql.stop(
        context.sql,
        accountId,
        id,
        {
          at: "form",
          why: "githost couldn't finish just now. Press again and it goes on from here.",
        },
        false,
      );
      return;
    }
    const wait = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
    queue(context, { id, act, attempt: attempt + 1 }, Date.now() + wait);
  }
}

/** Its pull request is open still, and has been for so many milliseconds. */
interface Waiting {
  readonly waited: number;
}

/** The name githost made up was taken, so it goes on under another: this step made nothing. */
interface Renamed {
  readonly plan: Proposal.Plan;
}

/** The first thing the start hasn't made: made, and answered to be written down. */
async function next(
  context: Account.Context,
  going: Going,
): Promise<Proposal.Made | Waiting | Renamed> {
  const { plan, made } = going;
  const repoId = made.repoId ?? plan.repository.repoId;
  if (repoId === null) return await makeRepository(context, going);
  if (made.pull !== undefined && made.commit === undefined)
    return await merged(context, going, repoId, made.pull);
  if (made.byPull === true && made.commit === undefined)
    return { repoId, pull: await openPull(context, going, repoId) };
  if (made.commit === undefined)
    return { repoId, ...(await writeFiles(context, going, repoId)) };
  if (made.issue === undefined)
    return { issue: await openIssue(context, going, repoId) };
  if (made.agentId === undefined) return await makeLead(context, going, repoId);
  if (made.role === undefined) {
    await giveRole(context, going, repoId, made.agentId);
    return { role: true };
  }
  if (made.assigned === undefined) {
    await assignLead(context, repoId, made.issue, made.agentId);
    return { assigned: true };
  }
  return {
    sessionId: await startLead(context, going, {
      agentId: made.agentId,
      issue: made.issue,
    }),
  };
}

/**
 * This step as it was first asked for, written down before it is, and whether it was asked before with no answer
 * kept. `what` names the thing it makes, so a plan changed since begins again.
 */
function asking(
  context: Account.Context,
  { id, start }: Going,
  what: readonly (string | number)[],
): Proposal.Trying & { readonly again: boolean } {
  const key = JSON.stringify(what);
  if (start.trying?.what === key) return { ...start.trying, again: true };
  const trying: Proposal.Trying = {
    what: key,
    at: Date.now(),
    cause: start.cause,
  };
  ProposalSql.setTrying(context.sql, context.entity.accountId, id, trying);
  return { ...trying, again: false };
}

/** S(auth, "program") for the person, to `aud`. */
const seal = (
  context: Account.Context,
  aud: "auth" | "repo",
): Promise<string> =>
  signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "program",
    aud: [aud],
    acting: { for: context.entity.accountId },
    rid: crypto.randomUUID(),
  });

const fullName = ({ repository }: Proposal.Plan): string =>
  repository.owner + "/" + repository.name;

/**
 * The plan under a name nobody holds, where githost made the taken one up from the words: its person never chose it, so
 * it's nothing to stop them for (githost#1093). Undefined where they did choose it, or none is free. One
 * subrequest however many are held; another start taking the name meanwhile only brings this back, further along.
 */
async function underAnother(
  context: Account.Context,
  plan: Proposal.Plan,
): Promise<Proposal.Plan | undefined> {
  const { ownerId, name, insteadOf } = plan.repository;
  const first = insteadOf ?? name;
  if (first !== nameFrom(plan.words)) return undefined;
  const all = namesAfter(first);
  const left = all.slice(all.indexOf(name) + 1);
  const held = await heldNames(context.directory, ownerId, left);
  const free = left.find((n) => !held.has(n));
  return free === undefined
    ? undefined
    : {
        ...plan,
        repository: { ...plan.repository, name: free, insteadOf: first },
      };
}

/**
 * The plan under another name for its lead, where the taken one is what githost names a lead after its repository. One
 * its person typed is theirs to change: that's whom they'd look for. As underAnother otherwise.
 */
async function ledByAnother(
  context: Account.Context,
  plan: Proposal.Plan,
): Promise<Proposal.Plan | undefined> {
  const { owner, name, insteadOf } = plan.repository;
  const first = leadFor(insteadOf ?? name, true);
  const all = leadsAfter(first);
  if (plan.lead !== first && !all.includes(plan.lead)) return undefined;
  const left = all.slice(all.indexOf(plan.lead) + 1);
  const login = (n: string): string => `${owner}/${n}`.toLowerCase();
  const [held] = await batch(context.directory, [
    agentsByLoginsQuery(left.map(login), "retired-too"),
  ] as const);
  const lead = left.find((n) => !held.some((a) => a.asked === login(n)));
  return lead === undefined ? undefined : { ...plan, lead };
}

/** The repository, or the one an earlier try made. */
async function makeRepository(
  context: Account.Context,
  going: Going,
): Promise<Proposal.Made | Renamed> {
  const { plan } = going;
  const { ownerId, name, visibility } = plan.repository;
  const { cause } = asking(context, going, [
    "repository",
    ownerId,
    name,
    visibility,
  ]);
  try {
    const made = await RepoService.createRepo(
      {
        RepoService: context.env.RepoService,
        token: await seal(context, "repo"),
      },
      {
        owner: { id: ownerId },
        name,
        visibility,
        description: titleFrom(plan.words),
        cause,
      },
    );
    return { repoId: made.repoId };
  } catch (error) {
    if (!(error instanceof HttpError) || passing(error)) throw error;
    const there = error.errors?.[0]?.field === "name";
    const deleted = error.type === "restorable";
    if (there || deleted) {
      const another = await underAnother(context, plan);
      if (another !== undefined) return { plan: another };
    }
    const full = fullName(plan);
    throw new Refused(
      "name",
      there
        ? `There's a repository named ${full} already. Give this one another name, or choose \u201cOne you have\u201d to start in it`
        : deleted
          ? `${full} was deleted lately, and can still be brought back, so its name is taken. Give this one another name, or bring the old one back under Settings \u203a Repositories`
          : `${full} can't be made: ${whyOf(error)}`,
    );
  }
}

/** One of the start's files, as it writes it. */
function textOf(
  context: Account.Context,
  plan: Proposal.Plan,
  path: string,
): string {
  if (path === AGENTS_FILE)
    return agentsFile({
      name: plan.repository.name,
      person: context.entity.login,
      words: plan.words,
      understood: plan.understood ?? "",
    });
  const role = ROLE_FILES.find((r) => path.endsWith(`/${r}.md`));
  if (role === undefined)
    throw new Refused("files", "A start has nothing to write in " + path);
  return ROLES[role];
}

/** The files, committed where there are none, in one commit; "none" when they're all there. */
async function writeFiles(
  context: Account.Context,
  going: Going,
  repoId: number,
): Promise<Pick<Proposal.Made, "commit" | "byPull">> {
  const { plan } = going;
  if (plan.files.length === 0) return { commit: "none" };
  const { again } = asking(context, going, ["files", repoId]);
  const full = fullName(plan);
  try {
    const { commit } = await CommitsClient.commitFiles(
      {
        RepoDomain: context.env.RepoDomain,
        token: await seal(context, "repo"),
      },
      repoId,
      {
        message: FILES_MESSAGE,
        // null: only where no file is, checked as it's committed.
        edits: plan.files.map((path) => ({
          path,
          content: textOf(context, plan, path),
          base: null,
        })),
      },
    );
    return { commit };
  } catch (error) {
    if (!(error instanceof HttpError) || passing(error)) throw error;
    // In a repository this start made, files with other text are an earlier try's, from before the words were
    // changed. They stay as they are, and the start goes on: the issue has the words as they are now, and
    // the lead is told to put AGENTS.md right (startLead).
    if (again && plan.repository.repoId === null && error.type === "changed")
      return { commit: "none" };
    if (error.code === "branch_protected") return { byPull: true };
    throw new Refused(
      "files",
      `The files couldn't be added to ${full}: ${whyOf(error)}`,
    );
  }
}

/** The files as a pull request, or the one an earlier try opened: its branch is this start's own. */
async function openPull(
  context: Account.Context,
  going: Going,
  repoId: number,
): Promise<number> {
  const { id, plan } = going;
  asking(context, going, ["pull", repoId]);
  try {
    const { number } = await StartsClient.openPull(
      {
        RepoDomain: context.env.RepoDomain,
        token: await seal(context, "repo"),
      },
      repoId,
      {
        branch: "githost/start-" + id,
        message: FILES_MESSAGE,
        ...pullWords({
          person: context.entity.login,
          lead: plan.repository.owner + "/" + plan.lead,
          words: plan.words,
          files: plan.files,
        }),
        files: plan.files.map((path) => ({
          path,
          text: textOf(context, plan, path),
        })),
      },
    );
    return number;
  } catch (error) {
    if (!(error instanceof HttpError) || passing(error)) throw error;
    throw new Refused(
      "files",
      `${fullName(plan)}'s default branch takes changes only by pull request, and one couldn't be opened: ${whyOf(error)}`,
    );
  }
}

/** Whether somebody has merged it: what was merged is what the start goes on from, whoever changed it first. */
async function merged(
  context: Account.Context,
  going: Going,
  repoId: number,
  pull: number,
): Promise<Proposal.Made | Waiting> {
  const { at } = asking(context, going, ["merged", repoId, pull]);
  const named = `${fullName(going.plan)}#${String(pull)}`;
  let stands: Awaited<ReturnType<typeof StartsClient.readPull>>;
  try {
    stands = await StartsClient.readPull(
      {
        RepoDomain: context.env.RepoDomain,
        token: await seal(context, "repo"),
      },
      repoId,
      pull,
      LEAD_ROLE,
    );
  } catch (error) {
    if (!(error instanceof HttpError) || passing(error)) throw error;
    // Not a word on whether it was merged: they may have lost access, or the repository may be gone.
    throw new Refused(
      "unread",
      `githost can't see whether ${named} was merged, because you can't read it now: ${whyOf(error)}`,
    );
  }
  if (stands.state === "open") return { waited: Date.now() - at };
  if (stands.state === "closed")
    throw new Refused(
      "closed",
      `${named} was closed${stands.by === null ? "" : ` by ${stands.by}`} without being merged, so nothing was started`,
    );
  if (stands.wrong !== null)
    throw new Refused(
      "files",
      `${named} is merged, but your lead can't start from it: ${stands.wrong.replace(/\.$/, "")}. Put that right on the default branch, then go on from here`,
    );
  return { commit: stands.commit };
}

/** Their words as an issue. */
async function openIssue(
  context: Account.Context,
  going: Going,
  repoId: number,
): Promise<number> {
  const { plan } = going;
  const { at } = asking(context, going, ["issue", repoId]);
  const { logins, teams } = candidates(plan.words, fullName(plan));
  const ids =
    logins.length === 0
      ? []
      : (
          await batch(context.directory, [
            accountsByLoginsQuery(logins),
            agentsByLoginsQuery(logins),
          ] as const)
        ).flatMap((found) => found.map((a) => a.id));
  const issue = await IssuesClient.openOnce(
    { RepoDomain: context.env.RepoDomain, token: await seal(context, "repo") },
    repoId,
    {
      title: titleFrom(plan.words),
      body: plan.words,
      mentions: [...new Set(ids)],
      mentionedTeams: teams,
    },
    at - CLOCKS_MS,
  );
  return issue.number;
}

/** The lead, with its budget, its role and where it runs. */
async function makeLead(
  context: Account.Context,
  going: Going,
  repoId: number,
): Promise<Proposal.Made | Renamed> {
  const { plan, start } = going;
  const { ownerId, owner } = plan.repository;
  const { at } = asking(context, going, [
    "lead",
    ownerId,
    plan.lead,
    plan.budget,
    repoId,
  ]);
  try {
    const made = await ProposalClient.makeLead(
      {
        AccountDomain: context.env.AccountDomain,
        token: await seal(context, "auth"),
      },
      { accountId: ownerId },
      {
        name: plan.lead,
        budget: plan.budget,
        repoId,
        place: plan.place,
        since: at - CLOCKS_MS,
        cause: start.cause,
      },
    );
    return { agentId: made.agentId };
  } catch (error) {
    if (!(error instanceof HttpError) || passing(error)) throw error;
    if (error.type === "already_exists") {
      const another = await ledByAnother(context, plan);
      if (another !== undefined) return { plan: another };
    }
    const login = owner + "/" + plan.lead;
    throw new Refused(
      "lead",
      error.type === "already_exists"
        ? `There's an agent named ${login} already. Give this one another name`
        : `${login} can't be made: ${whyOf(error)}`,
    );
  }
}

/**
 * The lead's role on the repository. A step of its own, once the lead is written down: where it's refused, as when the
 * repository was deleted meanwhile, the lead is still this start's.
 */
async function giveRole(
  context: Account.Context,
  { plan, start }: Going,
  repoId: number,
  agentId: number,
): Promise<void> {
  await TenantClient.putAccessByProgram(
    {
      TenantDomain: context.env.TenantDomain,
      token: await seal(context, "repo"),
    },
    { tenantId: plan.repository.ownerId },
    repoId,
    agentId,
    start.cause,
  );
}

/**
 * Their issue, given to the lead as they'd assign it by hand (githost#1106). It starts nobody: this claim isn't
 * a credential that could start an agent (issues-assign-start.ts), and the next step starts the lead.
 */
async function assignLead(
  context: Account.Context,
  repoId: number,
  issue: number,
  agentId: number,
): Promise<void> {
  await IssuesClient.assign(
    { RepoDomain: context.env.RepoDomain, token: await seal(context, "repo") },
    repoId,
    issue,
    [agentId],
    "add",
  );
}

/** Its first session, on their issue. */
async function startLead(
  context: Account.Context,
  going: Going,
  made: { readonly agentId: number; readonly issue: number },
): Promise<string | null> {
  const { id, plan, start } = going;
  const full = fullName(plan);
  const { login } = context.entity;
  return (
    await SessionClient.startByProgram(
      {
        AccountDomain: context.env.AccountDomain,
        token: await seal(context, "auth"),
      },
      { accountId: made.agentId },
      {
        id,
        login,
        goal: { repo: full, number: made.issue },
        message: firstMessage({
          person: "@" + login,
          issue: `${full}#${String(made.issue)}`,
          amount: amountWords(plan.budget),
          understood: plan.understood ?? "",
          // Files to write and none written: they were an earlier try's (writeFiles).
          older: going.made.commit === "none" && plan.files.length > 0,
        }),
        role: { program: full, role: LEAD_ROLE },
        cause: start.cause,
      },
    )
  ).session;
}

export type { ProposalMessage as Message };
export { STEP_COST, askNow, queue, step };

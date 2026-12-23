// Proposals at a person's own object: a connected chat or the page writes one, its person presses it, and the
// press queues the start's steps (proposal-steps.ts), so nobody has to stay for them.
//
// The press hands out access and money, so it takes the person themselves (lib's actsAsPerson: signed
// in, on their full-access token, in a browser it opened, or through an app they connected): a fine-grained
// token and an agent are refused.
import { actsAsPerson } from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import { noCodespaceWords } from "@githost/lib/held-words";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { reservedAgentName, validAgentName } from "../account/names.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as InCodespaces from "../place/in-codespaces.ts";
import * as PlaceOps from "../place/place-ops.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signInRequired } from "../route-guard.ts";
import * as Proposal from "./proposal.ts";
import * as ProposalSql from "./proposal-sql.ts";
import * as ProposalSteps from "./proposal-steps.ts";
import { AGENTS_FILE, ROLE_FILES } from "./proposal-words.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** An id: 128 bits, in hex. The page makes its own, so a press sent twice is one start. */
const ID = /^[0-9a-f]{32}$/;
/** A repository's name, as RepoService takes it, and an owner's login. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** Most files a start writes, and characters in one's path. */
const MAX_FILES = 10;
const MAX_PATH = 255;

const newId = (): string =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

function parseWords(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > Proposal.MAX_WORDS
  )
    throw invalid(
      "words: what they want made, 1 to " +
        String(Proposal.MAX_WORDS) +
        " characters",
    );
  return value;
}

function parseUnderstood(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > Proposal.MAX_UNDERSTOOD)
    throw invalid(
      "understood: null or at most " +
        String(Proposal.MAX_UNDERSTOOD) +
        " characters",
    );
  return value.trim() === "" ? null : value;
}

const isVisibility = (value: unknown): value is "private" | "public" =>
  value === "private" || value === "public";

function parseRepoName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !REPO_NAME.test(value) ||
    /^\.{1,2}$/.test(value)
  )
    throw invalid("repository.name: 1 to 100 letters, digits, '.', '-' or '_'");
  return value;
}

function parseOwner(value: unknown): string {
  if (typeof value !== "string" || !OWNER.test(value))
    throw invalid("repository.owner: a person's or an organization's login");
  return value;
}

function parseLead(value: unknown): string {
  if (
    typeof value !== "string" ||
    !validAgentName(value) ||
    reservedAgentName(value)
  )
    throw invalid(
      "lead: a name of letters, digits and single hyphens, at most 39",
    );
  return value;
}

function parseBudget(value: unknown): number {
  if (!BudgetOps.isAmount(value)) throw invalid("budget: " + BudgetOps.AMOUNT);
  return value;
}

/** What's asked; anything but the words may be left out. */
function parseAsk(body: unknown): Proposal.Ask {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { repository, lead, budget } = body;
  let repo: Proposal.Repository | null = null;
  if (repository !== undefined && repository !== null) {
    if (!AccountOps.isRecord(repository))
      throw invalid("repository: null or {owner, name, visibility, exists}");
    const visibility = repository["visibility"] ?? null;
    if (visibility !== null && !isVisibility(visibility))
      throw invalid("repository.visibility: private, public or null");
    // Left out: one the start makes.
    const exists = repository["exists"] ?? false;
    if (typeof exists !== "boolean")
      throw invalid("repository.exists: true for one they have, or false");
    repo = {
      owner: parseOwner(repository["owner"]),
      name: parseRepoName(repository["name"]),
      visibility,
      exists,
    };
  }
  return {
    words: parseWords(body["words"]),
    understood: parseUnderstood(body["understood"]),
    repository: repo,
    lead: lead === undefined || lead === null ? null : parseLead(lead),
    budget:
      budget === undefined || budget === null ? null : parseBudget(budget),
  };
}

function parseVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw invalid("version: the one it was read at");
  return value;
}

/** PUT /proposals/:id: {ask, version}. */
function parseChange(body: unknown): Proposal.ChangeBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return { ask: parseAsk(body["ask"]), version: parseVersion(body["version"]) };
}

const isPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= MAX_PATH &&
  !value.startsWith("/") &&
  !value.split("/").includes("..") &&
  // Only what a start has words for.
  (value === AGENTS_FILE || ROLE_FILES.some((r) => value.endsWith(`/${r}.md`)));

/** The plan a press freezes. Every field is there: nothing the person wasn't shown is filled in after. */
function parsePlan(value: unknown): Proposal.Plan {
  if (!AccountOps.isRecord(value)) throw invalid("plan: an object");
  const { repository, files } = value;
  if (!AccountOps.isRecord(repository))
    throw invalid("plan.repository: an object");
  const { ownerId, repoId, visibility } = repository;
  if (!AccountOps.isId(ownerId))
    throw invalid("plan.repository.ownerId: an id");
  if (repoId !== null && !AccountOps.isId(repoId))
    throw invalid("plan.repository.repoId: an id, or null for a new one");
  if (!isVisibility(visibility))
    throw invalid("plan.repository.visibility: private or public");
  if (!Array.isArray(files) || files.length > MAX_FILES || !files.every(isPath))
    throw invalid(
      "plan.files: at most " +
        String(MAX_FILES) +
        " paths, each one a start writes",
    );
  // Null is an answer too, so one left out isn't taken for it.
  if (value["place"] === undefined)
    throw invalid(
      "plan.place: where the lead runs, or null for the first way set up",
    );
  const place = PlaceOps.parseChoice(value["place"]);
  return {
    words: parseWords(value["words"]),
    understood: parseUnderstood(value["understood"]),
    repository: {
      ownerId,
      owner: parseOwner(repository["owner"]),
      name: parseRepoName(repository["name"]),
      visibility,
      repoId,
    },
    files: [...files],
    lead: parseLead(value["lead"]),
    budget: parseBudget(value["budget"]),
    place,
  };
}

/** PUT /proposals/:id/plan: {plan, version}. */
function parsePress(body: unknown): Proposal.PressBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { version } = body;
  return {
    plan: parsePlan(body["plan"]),
    version: version === null ? null : parseVersion(version),
  };
}

/** The person this object is, themselves or through a chat they connected. An agent has none, nor an organization. */
function requirePerson(access: Account.ContextAccess): number {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "User" ||
    !AccountOps.isSelf(access) ||
    principal?.kind !== "user"
  )
    throw notFound();
  AccountOps.requireFullCredential(access);
  return entity.accountId;
}

/**
 * The person themselves (actsAsPerson): who may press, an app they connected included, since it's them
 * (githost#583). Handing the person the page to look at first is a choice the chat makes from what they
 * said, because the page shows a program's parts better than a chat; it guards nothing.
 */
function requirePresser(access: Account.ContextAccess): number {
  const accountId = requirePerson(access);
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || !actsAsPerson(principal))
    throw signInRequired(
      "Starting a program takes you: do it at New → Program.",
    );
  return accountId;
}

const viewOf = (p: Proposal.Val, now: number): Proposal.View => ({
  ...p,
  state: Proposal.stateOf(p, now),
});

function found(
  access: Account.ContextAccess,
  accountId: number,
  id: string,
): Proposal.Val {
  const p = ID.test(id)
    ? ProposalSql.select(access.context.sql, accountId, id)
    : undefined;
  if (p === undefined) throw notFound();
  return p;
}

const changed = (message: string): HttpError =>
  new HttpError({ status: 409, type: "proposal-changed", message });

const pressed = (): HttpError =>
  new HttpError({
    status: 409,
    type: "proposal-pressed",
    message: "This one was started already, so it can't be changed",
  });

const expired = (): HttpError =>
  new HttpError({
    status: 410,
    type: "proposal-expired",
    message: "This proposal has run out: write a new one",
  });

/** POST /proposals. */
function create(
  access: Account.ContextAccess,
  ask: Proposal.Ask,
  now: number,
): Proposal.View {
  const accountId = requirePerson(access);
  const { context } = access;
  // Which app it is comes from its seal, never from what it says of itself.
  const credential = AccountOps.principalOf(access)?.credential;
  const client = credential?.kind === "connector" ? credential.app : null;
  return context.storage.transactionSync(() => {
    ProposalSql.sweep(context.sql, accountId, now);
    if (client === null) ProposalSql.makeRoom(context.sql, accountId);
    else if (
      ProposalSql.countWaiting(context.sql, accountId) >= Proposal.MAX_WAITING
    )
      throw new HttpError({
        status: 409,
        type: "too-many-proposals",
        message:
          String(Proposal.MAX_WAITING) +
          " proposals wait to be started already: change one of those",
      });
    return viewOf(
      ProposalSql.insert(context.sql, accountId, newId(), ask, client, now),
      now,
    );
  });
}

/** GET /proposals/:id. */
function get(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Proposal.View {
  return viewOf(found(access, requirePerson(access), id), now);
}

/** GET /proposals: starts that were pressed and never finished. */
function unfinished(
  access: Account.ContextAccess,
  now: number,
): readonly Proposal.View[] {
  const accountId = requirePerson(access);
  return ProposalSql.selectUnfinished(access.context.sql, accountId, now).map(
    (p) => viewOf(p, now),
  );
}

/** PUT /proposals/:id. */
function change(
  access: Account.ContextAccess,
  id: string,
  body: Proposal.ChangeBody,
  now: number,
): Proposal.View {
  const accountId = requirePerson(access);
  const p = found(access, accountId, id);
  if (p.plan !== null) throw pressed();
  if (p.expiresAt <= now) throw expired();
  if (p.version !== body.version)
    throw changed("This proposal has changed since you read it: read it again");
  return viewOf(
    ProposalSql.update(access.context.sql, accountId, id, body.ask, now),
    now,
  );
}

/**
 * Whether the lead has somewhere to run, asked before anything is made: its first session is the start's last step, and
 * a place refused there leaves a repository, an issue and a lead with nowhere to work. A place that would only have the
 * session wait is fine. An organization's computers are its own object's to judge, as the lead is made.
 */
function requireSomewhere(
  access: Account.ContextAccess,
  { place, repository }: Proposal.Plan,
): void {
  // Nothing chosen: the lead waits for somewhere to run, and says so.
  if (place === null) return;
  const { context } = access;
  const { accountId } = context.entity;
  if (repository.ownerId !== accountId) {
    if (place.place === "codespaces")
      throw invalid(
        "Codespaces are a person's own, and an organization's agents don't run in them. Choose where else it runs",
      );
    return;
  }
  PlaceOps.requirePlaceable(access, place, accountId);
  if (place.place !== "codespaces") return;
  // As the lead's own first start would be sent (runner-ops.ts pickCodespace).
  const to = InCodespaces.standing(RunnerOps.codespacesOf(context));
  if (to.state === "none" || to.state === "not-standing-by")
    throw new HttpError({
      status: 422,
      type: "no-codespace",
      message: noCodespaceWords(to.state === "none" ? null : to.at.displayName),
    });
}

/**
 * PUT /proposals/:id/plan: the press, and pressing again. The first freezes the plan. A later one may
 * change what hasn't been made yet, such as a name that was taken. It queues the steps, in the transaction that
 * keeps the plan; one whose steps are going already, or are done, is answered as it is.
 */
function press(
  access: Account.ContextAccess,
  id: string,
  body: Proposal.PressBody,
  now: number,
): Proposal.View {
  const accountId = requirePresser(access);
  if (!ID.test(id)) throw notFound();
  const { context, caller } = access;
  const { plan } = body;
  // requirePresser found a principal, so there are claims.
  const cause = Audit.causeOf(
    caller.kind === "claims" ? caller.opened.claims : undefined,
  );
  return context.storage.transactionSync(() => {
    let p = ProposalSql.select(context.sql, accountId, id);
    if (p === undefined) {
      // The page's own, pressed without being kept first; a version read says there was one.
      if (body.version !== null) throw notFound();
      ProposalSql.sweep(context.sql, accountId, now);
      ProposalSql.makeRoom(context.sql, accountId);
      p = ProposalSql.insert(
        context.sql,
        accountId,
        id,
        {
          words: plan.words,
          understood: plan.understood,
          repository: null,
          lead: null,
          budget: null,
        },
        null,
        now,
      );
    }
    const state = Proposal.stateOf(p, now);
    if (state === "started" || state === "starting") {
      // It waits for its pull request, and somebody who sees it merged asks: its one queued step is brought forward.
      const start = ProposalSql.selectStart(context.sql, accountId, id);
      if (Proposal.waitsForPull(p) && start !== undefined)
        ProposalSteps.askNow(context, { id, act: start.cause.act });
      return viewOf(p, now);
    }
    if (state === "expired") throw expired();
    if (p.plan === null && p.client !== null && p.version !== body.version)
      throw changed(
        "This proposal changed after the page was drawn: look at it again before you start it",
      );
    if (p.plan !== null) {
      const what = Proposal.frozen(p.plan, plan, p.made);
      if (what !== null)
        throw changed(
          "This start has already made " + what + ", so that can't change here",
        );
    }
    if (p.made.agentId === undefined) requireSomewhere(access, plan);
    const started = ProposalSql.press(
      context.sql,
      accountId,
      id,
      plan,
      cause,
      now,
    );
    ProposalSteps.queue(context, { id, act: cause.act, attempt: 0 }, now);
    return viewOf(started, now);
  });
}

/**
 * DELETE /proposals/:id: given up, or never wanted. Its person's, as the press is. What a start made stays theirs, a
 * pull request still open included. One whose steps are going isn't given up under them, unless it only waits.
 */
function giveUp(access: Account.ContextAccess, id: string, now: number): void {
  const accountId = requirePresser(access);
  const { context } = access;
  context.storage.transactionSync(() => {
    const p = found(access, accountId, id);
    const state = Proposal.stateOf(p, now);
    if (
      state === "started" ||
      (state === "starting" && !Proposal.waitsForPull(p))
    )
      throw new HttpError({
        status: 409,
        type: "proposal-pressed",
        message:
          state === "started"
            ? "This one has started. Stop its lead instead"
            : "This one is being started now, so it can't be given up",
      });
    ProposalSql.remove(context.sql, accountId, id);
  });
}

export {
  change,
  create,
  giveUp,
  get,
  parseAsk,
  parseChange,
  parsePlan,
  parsePress,
  press,
  unfinished,
};

// Proposals at a person's own object: a connected chat or the page writes one, only the person
// themselves presses it, and the request that takes a start's steps writes down each thing it made.
//
// The press hands out access and money, so it takes the person themselves (lib's actsAsPerson: signed
// in, on their full-access token, or in a browser it opened), at githost: a fine-grained token, a
// connected chat (which is its person everywhere else) and an agent are refused. The steps themselves are asked by the page on the
// person's own seal, each at the object that decides it. Nothing here acts for them.
import { actsAsPerson, viaConnection } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { reservedAgentName, validAgentName } from "../account/names.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as PlaceOps from "../place/place-ops.ts";
import { signInRequired } from "../route-guard.ts";
import * as Proposal from "./proposal.ts";
import * as ProposalSql from "./proposal-sql.ts";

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
  !value.split("/").includes("..");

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
    throw invalid("plan.files: at most " + String(MAX_FILES) + " paths");
  const place = PlaceOps.parseChoice(value["place"]);
  if (place === null) throw invalid("plan.place: where the lead runs");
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

/** POST /proposals/:id/made: {hold, made, end}. */
function parseMade(body: unknown): Proposal.MadeBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { hold, made, end } = body;
  if (typeof hold !== "string" || !ID.test(hold))
    throw invalid("hold: what the press answered");
  if (!AccountOps.isRecord(made)) throw invalid("made: an object");
  if (end !== "done" && end !== "stopped" && end !== null)
    throw invalid("end: done, stopped or null");
  const { repoId, commit, issue, agentId, sessionId } = made;
  for (const [name, id] of Object.entries({ repoId, issue, agentId }))
    if (id !== undefined && !AccountOps.isId(id))
      throw invalid("made." + name + ": an id");
  for (const [name, text] of Object.entries({ commit, sessionId }))
    if (
      text !== undefined &&
      (typeof text !== "string" || !/^[0-9a-z-]{1,64}$/.test(text))
    )
      throw invalid("made." + name + ": an id");
  return {
    hold,
    made: {
      ...(AccountOps.isId(repoId) ? { repoId } : {}),
      ...(typeof commit === "string" ? { commit } : {}),
      ...(AccountOps.isId(issue) ? { issue } : {}),
      ...(AccountOps.isId(agentId) ? { agentId } : {}),
      ...(typeof sessionId === "string" ? { sessionId } : {}),
    },
    end,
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
 * The person themselves (actsAsPerson), at githost: who may press. A chat is its person for everything
 * else, but the yes to what it proposed is theirs to give on the page, never in the chat that proposed
 * it (githost#583).
 */
function requirePresser(access: Account.ContextAccess): number {
  const accountId = requirePerson(access);
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    !actsAsPerson(principal) ||
    viaConnection(principal)
  )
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
 * PUT /proposals/:id/plan: the press, and pressing again. The first freezes the plan. A later one may
 * change what hasn't been made yet, such as a name that was taken. `hold` goes to one request at a time.
 */
function press(
  access: Account.ContextAccess,
  id: string,
  body: Proposal.PressBody,
  now: number,
): Proposal.Pressed {
  const accountId = requirePresser(access);
  if (!ID.test(id)) throw notFound();
  const { context } = access;
  const { plan } = body;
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
    if (p.doneAt !== null) return { proposal: viewOf(p, now), hold: null };
    if (p.expiresAt <= now) throw expired();
    if (p.plan === null && p.client !== null && p.version !== body.version)
      throw changed(
        "This proposal changed after the page was drawn: look at it again before you start it",
      );
    const held = ProposalSql.selectHold(context.sql, accountId, id);
    if (
      held?.hold !== undefined &&
      held.hold !== null &&
      (held.heldUntil ?? 0) > now
    )
      return { proposal: viewOf(p, now), hold: null };
    if (p.plan !== null) {
      const what = Proposal.frozen(p.plan, plan, p.made);
      if (what !== null)
        throw changed(
          "This start has already made " + what + ", so that can't change here",
        );
    }
    const hold = newId();
    return {
      proposal: viewOf(
        ProposalSql.press(
          context.sql,
          accountId,
          id,
          plan,
          hold,
          p.plan !== null && Proposal.sameRepository(p.plan, plan)
            ? (p.pressedAt ?? now)
            : now,
          now,
        ),
        now,
      ),
      hold,
    };
  });
}

/** POST /proposals/:id/made: written once each, by the request that has the hold. */
function made(
  access: Account.ContextAccess,
  id: string,
  body: Proposal.MadeBody,
  now: number,
): Proposal.View {
  const accountId = requirePresser(access);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const p = found(access, accountId, id);
    const held = ProposalSql.selectHold(context.sql, accountId, id);
    if (held?.hold !== body.hold)
      throw new HttpError({
        status: 409,
        type: "not-held",
        message: "Another request is taking this start's steps now",
      });
    // Written once: a thing made is never replaced by another.
    return viewOf(
      ProposalSql.record(
        context.sql,
        accountId,
        id,
        { ...body.made, ...p.made },
        body.end,
        now,
      ),
      now,
    );
  });
}

export {
  change,
  create,
  get,
  made,
  parseAsk,
  parseChange,
  parseMade,
  parsePlan,
  parsePress,
  press,
  unfinished,
};

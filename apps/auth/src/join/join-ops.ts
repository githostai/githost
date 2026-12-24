// Adding a computer with a code, at the account it will belong to
// (docs/contributing/runners.md, "Joining a computer"). Whoever may add a computer makes the code and
// says yes to the computer that answered it: signed in to githost themselves, or on their own full-access
// token (docs/api/runners.md) or in a browser it opened, never a fine-grained token or an
// agent's. The person at the computer says yes there. Only then does the computer collect a
// credential, with the secret it answered with.
//
// What the three words protect holds on a token too: the page shows them beside the computer's terminal, so
// a person says yes to the computer they're looking at. A token is shown none (JoinView), nor is a browser it opened, so its yes has to
// bring them from the computer itself, and a wrong one ends the code: a code given away, or guessed at, adds
// nobody's computer unseen.
//
// Who may is asked three times: as the code is made, at the page's yes, and as the computer collects, because
// that's when the credential is made. A code that doesn't work is one answer, whatever the reason.
//
// Interleaving: each op asks who may first, across an await, and then reads and writes the join in one
// synchronous stretch by one conditional statement, so two that race can't both change it.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { write } from "@githost/directory/d1";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as DeletionSql from "../deletion/deletion-sql.ts";
import * as Credential from "../credential/credential.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as TokenRunnersOps from "../credential/token-runners-ops.ts";
import { sameText } from "../device/device-public.ts";
import * as Runner from "../runner/runner.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import * as Join from "./join.ts";
import * as JoinD1 from "./join-d1.ts";
import * as JoinSql from "./join-sql.ts";
import { pickWords } from "./join-words.ts";

/** How many codes one press draws before it gives up on a clash (32^12 codes: never, in practice). */
const DRAWS = 2;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** The one answer for a code or a join that doesn't work: never made, run out, used, or someone else's. */
const noJoin = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const signin = (context: Account.Context) => SignInD1.writer(context.signin);

/** This account's join by its id, while it lasts. */
function find(
  context: Account.Context,
  id: string,
  now: number,
): Join.Row | undefined {
  const { accountId } = context.entity;
  return JoinSql.select(context.sql, { accountId, id }, now);
}

/** Whether the computer has collected its credential: its row is made then. */
function collected(context: Account.Context, row: Join.Row): boolean {
  if (row.runnerId === null) return false;
  const runner = RunnerSql.select(context.sql, {
    accountId: row.accountId,
    id: row.runnerId,
  });
  return runner !== undefined;
}

/** The token the caller came on, or null for a person signed in themselves. */
function tokenOf(access: Account.ContextAccess): string | null {
  const credential = AccountOps.principalOf(access)?.credential;
  return credential?.kind === "token" ? credential.id : null;
}

const view = (access: Account.ContextAccess, row: Join.Row): Join.View =>
  Join.viewOf(row, collected(access.context, row), tokenOf(access) === null);

/** POST /joins: a code for one computer, shown this once. Its hash is kept here, and whose it is in D1. */
async function make(
  access: Account.ContextAccess,
  now: number,
): Promise<Join.Made> {
  const by = await RunnerOps.requireRole(access, "owner");
  const { context } = access;
  const { accountId } = RunnerOps.requireLiveOwner(context);
  RunnerOps.requireRoom(context);
  const expiresAt = now + Join.TTL_MS;
  for (let draw = 0; draw < DRAWS; draw++) {
    const code = Join.drawCode();
    const codeHash = await Credential.hash(code);
    const id = String(accountId) + "-" + crypto.randomUUID().replace(/-/g, "");
    context.storage.transactionSync(() => {
      JoinSql.sweep(context.sql, accountId, now);
      if (JoinSql.countOpen(context.sql, accountId, now) >= Join.MAX_OPEN)
        throw new HttpError({
          status: 422,
          type: "too-many-codes",
          message:
            "There are " +
            String(Join.MAX_OPEN) +
            " codes waiting for a computer already. Use one of them, or wait for them to run out",
        });
      JoinSql.insert(context.sql, {
        accountId,
        id,
        codeHash,
        madeBy: by,
        madeAt: now,
        expiresAt,
      });
    });
    const [kept] = await write(signin(context), [
      JoinD1.insertQuery({ codeHash, accountId, expiresAt }),
    ]);
    if (kept.length === 1) return { id, code: Join.shownCode(code), expiresAt };
    JoinSql.refuse(context.sql, { accountId, id }, null, now);
  }
  throw new HttpError({
    status: 503,
    type: "unavailable",
    message: "No code free just now: try again",
  });
}

/** GET /joins/:id: how it stands, for whoever may say yes to it. */
async function look(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<Join.View> {
  await RunnerOps.requireRole(access, "owner");
  const row = find(access.context, id, now);
  if (row === undefined) throw noJoin();
  return view(access, row);
}

/** POST /joins/:id/add's body: the words the page showed, who else may start agents there, and a name for it. */
function parseAdd(body: Readonly<Record<string, unknown>>): {
  readonly words: string;
  readonly others: readonly number[];
  readonly name: string | null;
} {
  const { words, others = [], name } = body;
  if (
    !Array.isArray(others) ||
    others.length > Join.MAX_OTHERS ||
    !others.every((id) => typeof id === "number" && AccountOps.isId(id))
  )
    throw invalid(
      "others: at most " + String(Join.MAX_OTHERS) + " account ids",
    );
  // As the terminal shows them or the page did: any case, any spacing.
  const said =
    typeof words === "string"
      ? words.trim().toLowerCase().split(/\s+/).join(" ")
      : "";
  return {
    words: said,
    others,
    // Left out or left empty, it goes by what it calls itself.
    name:
      name === undefined || name === null || name === ""
        ? null
        : RunnerOps.parseName(name),
  };
}

/**
 * POST /joins/:id/add: the page's yes, to the computer whose three words it showed. The words come back with
 * it, so a yes is only ever to what was on the page. Whoever says it registers the computer, so it's theirs to
 * say who else may start agents on it (RunnerOps.changeAllowed): nobody, unless they name them here.
 */
async function add(
  access: Account.ContextAccess,
  id: string,
  yes: {
    readonly words: string;
    readonly others: readonly number[];
    readonly name: string | null;
  },
  now: number,
): Promise<Join.View> {
  const by = await RunnerOps.requireRole(access, "owner");
  const { context } = access;
  const { accountId } = RunnerOps.requireLiveOwner(context);
  RunnerOps.requireRoom(context);
  const through = tokenOf(access);
  // Who else may start agents on a computer is the person's to say, themselves (PUT
  // /runners/:id/allowed/:accountId asks the same): never a fine-grained token's.
  if (yes.others.length > 0)
    AccountOps.refuseNarrowPerson(
      access,
      "Letting someone else start agents on your computer takes you: do it from its page on githost.",
    );
  const asked = find(context, id, now);
  if (asked === undefined) throw noJoin();
  if (asked.words === null || !sameText(asked.words, yes.words)) {
    // On a token, nothing showed the words: a wrong one is a guess, and it ends the code.
    if (through !== null && asked.words !== null && asked.addedAt === null)
      JoinSql.refuse(context.sql, { accountId, id }, null, now);
    throw noJoin();
  }
  // The words were right, so whoever asks has seen the computer's terminal: say what it waits for. Each side
  // says yes after seeing the other's, so the page offers Add only from here, and a script waits the same.
  if (asked.allowedAt === null)
    throw new HttpError({
      status: 409,
      type: "computer-not-yet",
      message:
        "githost-runner on that computer hasn't said yes yet: answer y there, then say yes here.",
    });
  const name = yes.name === asked.name ? null : yes.name;
  // Pressed again once the computer joined, the name is its own by now.
  if (name !== null && asked.addedAt === null)
    RunnerOps.requireNameFree(context, name, null);
  const row = JoinSql.add(
    context.sql,
    { accountId, id },
    {
      id: by,
      now,
      runnerId: RunnerOps.newRunnerId(),
      others: [...new Set(yes.others)].filter((other) => other !== by),
      name,
      through,
    },
  );
  if (row !== undefined) return view(access, row);
  // Pressed twice: it's as it was said the first time.
  const before = find(context, id, now);
  if (before === undefined || before.addedAt === null) throw noJoin();
  return view(access, before);
}

/** POST /joins/:id/refuse: "Not this computer", or a code no longer wanted. The code is done. */
async function refuse(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<void> {
  await RunnerOps.requireRole(access, "owner");
  const { context } = access;
  const { accountId } = context.entity;
  const row = JoinSql.refuse(context.sql, { accountId, id }, "page", now);
  if (row === undefined) throw noJoin();
  if (row.answeredAt === null)
    await write(signin(context), [JoinD1.deleteQuery(row.codeHash)]);
}

/** POST /service/join's body, and POST /joins/answer's: what a computer sends, and where api saw it. */
function parseAnswer(body: unknown): Join.AnswerBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { code, secret, name, system, capacity, ip, place } = body;
  const plain = typeof code === "string" ? Join.plainCode(code) : undefined;
  if (plain === undefined) throw noJoin();
  if (typeof secret !== "string" || !Join.SECRET.test(secret))
    throw invalid("secret: 32 random bytes, as 64 hex characters");
  if (typeof name !== "string" || Join.said(name) === "")
    throw invalid("name: what the computer is called");
  if (typeof system !== "string") throw invalid("system: what it runs");
  if (
    capacity !== null &&
    (typeof capacity !== "number" ||
      !Number.isInteger(capacity) ||
      capacity < 1 ||
      capacity > Runner.MAX_CAPACITY)
  )
    throw invalid(
      "capacity: null or a whole number from 1 to " +
        String(Runner.MAX_CAPACITY),
    );
  return {
    code: plain,
    secret,
    name: Join.said(name),
    system: Join.said(system),
    capacity,
    ip: typeof ip === "string" ? Join.said(ip) : "",
    place: typeof place === "string" ? Join.said(place) : "",
  };
}

/** POST /joins/answer: a computer has the code. The first to answer has it, in one write. */
async function answer(
  access: Account.ContextAccess,
  body: Join.AnswerBody,
  now: number,
): Promise<Join.Answered> {
  const { context } = access;
  const codeHash = await Credential.hash(body.code);
  const secretHash = await Credential.hash(body.secret);
  const { login, type } = RunnerOps.requireLiveOwner(context);
  const words = pickWords();
  const row = JoinSql.answer(context.sql, codeHash, {
    secretHash,
    name: body.name,
    system: body.system,
    capacity: body.capacity ?? Runner.DEFAULT_CAPACITY,
    ip: body.ip,
    place: body.place,
    words,
    now,
  });
  if (row === undefined) throw noJoin();
  return {
    join: row.id,
    account: login,
    accountType: type === "Organization" ? "Organization" : "User",
    words: words.split(" "),
    expiresIn: Math.floor((row.expiresAt - now) / 1000),
  };
}

/** The join a computer answered, by its id and the secret it answered with. */
async function mine(
  context: Account.Context,
  id: string,
  secret: string,
  now: number,
): Promise<Join.Row> {
  if (!Join.SECRET.test(secret)) throw noJoin();
  const secretHash = await Credential.hash(secret);
  const row = find(context, id, now);
  if (
    row === undefined ||
    row.secretHash === null ||
    !sameText(row.secretHash, secretHash)
  )
    throw noJoin();
  return row;
}

/** POST /joins/:id/said: what the person at the computer said. A no ends the code. */
async function said(
  access: Account.ContextAccess,
  id: string,
  params: { readonly secret: string; readonly yes: boolean },
  now: number,
): Promise<void> {
  const { context } = access;
  const row = await mine(context, id, params.secret, now);
  if (params.yes) JoinSql.allow(context.sql, row, now);
  else JoinSql.refuse(context.sql, row, "computer", now);
}

/**
 * POST /joins/:id/collect: the computer's credential, once both sides have said yes, to the secret it
 * answered with. Asked while either hasn't, it writes nothing. Whoever said yes on the page must still be one
 * who may: the credential is made now. Its text is kept nowhere, so an answer that was lost is made good by
 * another, which takes the first one's place in the same write; none once the computer has used it.
 */
async function collect(
  access: Account.ContextAccess,
  id: string,
  secret: string,
  now: number,
): Promise<Join.Collected> {
  const { context } = access;
  const before = await mine(context, id, secret, now);
  if (before.refusedAt !== null) return { state: "refused" };
  if (
    before.allowedAt === null ||
    before.addedBy === null ||
    before.runnerId === null
  )
    return { state: "waiting" };
  const { addedBy, runnerId } = before;
  if (!(await RunnerOps.ownsNow(access, addedBy))) throw noJoin();
  const { entity } = context;
  const type = entity.type === "Organization" ? "Organization" : "User";
  const name = before.givenName ?? before.name ?? "";
  const capacity = before.capacity ?? Runner.DEFAULT_CAPACITY;
  // Its queue first: a computer with a credential and no queue would be refused its socket.
  await RunnerQueueClient.create(
    {
      RunnerQueueDomain: context.env.RunnerQueueDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "runner-joined",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid: access.rid,
      }),
    },
    {
      runnerId,
      ownerId: entity.accountId,
      ownerType: type,
      name,
      kind: "local",
      capacity,
    },
  ).catch((error: unknown) => {
    // Made as it collected before.
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
  });
  const end =
    before.addedThrough === null
      ? null
      : await holdFor(
          access,
          before.addedThrough,
          addedBy,
          runnerId,
          name,
          now,
        );
  const token = Credential.mint("n", entity.accountId);
  const hash = await Credential.hash(token);
  // The computer's adding goes in its owner's audit log, by whoever said yes on the page, through what they
  // said it on: their token's id, or signed in. One act with the runner's row, so it can't be left out.
  const actor: Audit.Actor = {
    by: { kind: "user", id: addedBy, owner: null, chain: [] },
    through:
      before.addedThrough === null
        ? { kind: "signed-in", id: null, session: null }
        : { kind: "token", id: before.addedThrough, session: null },
    login: null,
  };
  AuditActs.act(context, { actor, now }, () => {
    const { accountId } = RunnerOps.requireLiveOwner(context);
    const row = find(context, id, now);
    if (row === undefined || row.refusedAt !== null) throw noJoin();
    // Deleted while the computer was being added: its computers are removed, and none is added.
    if (DeletionSql.selectMark(context.sql, accountId) !== undefined)
      throw noJoin();
    const runner = RunnerSql.select(context.sql, { accountId, id: runnerId });
    if (runner === undefined) {
      RunnerOps.requireRoom(context);
      RunnerSql.insert(context.sql, {
        accountId,
        id: runnerId,
        name,
        kind: "local",
        capacity,
        hash,
        agentId: null,
        createdBy: addedBy,
        createdAt: now,
        madeWith: before.addedThrough,
        endsAt: end?.endsAt ?? null,
        callsItself: before.givenName === null ? null : before.name,
      });
      WaitingStartQueue.look(context.sql);
      AuditSql.entry(context.sql, {
        what: "computer",
        who: null,
        on: { kind: "computer", id: runnerId },
        before: null,
        after: {
          name,
          kind: "local",
          createdBy: addedBy,
          madeWith: before.addedThrough,
        },
      });
      if (end !== null) RunnerOps.queueEnds(context, runnerId, end.endsAt);
      for (const allowedId of Join.othersOf(row))
        RunnerOps.changeList(
          context,
          { accountId, id: runnerId, name },
          { allowedId, change: "added", changedBy: addedBy, at: now },
        );
      return;
    }
    if (
      !RunnerSql.replaceUnused(context.sql, { accountId, id: runnerId }, hash)
    )
      throw noJoin();
  });
  console.log(
    JSON.stringify({
      event: "computer-joined",
      accountId: entity.accountId,
      runnerId,
      by: addedBy,
    }),
  );
  return { state: "joined", id: runnerId, token };
}

/**
 * A yes said with a person's token: their object says whether the token still stands to add this
 * computer, keeps it there so the token's early end reaches it, and says when the token ends, which the
 * computer ends by (githost#549; TokenRunnersOps.holdRunner). Here when the computer is the person's own,
 * else one call. Asked before the computer is made: a revoke before it is no computer, one after finds
 * it there, and one while this awaits refuses the join, which the write after finds. noJoin when it
 * doesn't stand.
 */
async function holdFor(
  access: Account.ContextAccess,
  tokenId: string,
  addedBy: number,
  runnerId: string,
  name: string,
  now: number,
): Promise<Credential.TokenRunnerHeld> {
  const { context } = access;
  const ownerId = context.entity.accountId;
  const body = { ownerId, runnerId, name };
  try {
    if (addedBy === ownerId)
      return TokenRunnersOps.holdRunner(context, tokenId, body, now);
    return await CredentialClient.holdRunner(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "token-runner",
          aud: ["auth"],
          acting: { for: ownerId },
          rid: access.rid,
        }),
      },
      { accountId: addedBy },
      tokenId,
      body,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw noJoin();
    throw error;
  }
}

/** GET /stands: whether this person's account is in use, for an organization they say they own. */
const stands = (context: Account.Context): { readonly stands: boolean } => ({
  stands:
    context.entity.type === "User" &&
    context.entity.revokedAt === null &&
    context.entity.retiredAt === null,
});

export {
  add,
  answer,
  collect,
  look,
  make,
  noJoin,
  parseAdd,
  parseAnswer,
  refuse,
  said,
  stands,
};

// The machine aspect's ops, at a person's own object: the machines their agents have connected from
// through githost's plugin, and their answer for each machine's transcripts (requirements §7).
// Nothing uploads from a machine until its answer is `githost`; the first time one of their
// agents connects from it, it's ready for them ("Is <machine> yours?").
import { isAgentId } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { signService } from "../sign.ts";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as EndingOps from "../credential/ending-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as Machine from "./machine.ts";
import type * as MachineActor from "./machine-actor.ts";
import * as MachineClient from "./machine-client.ts";
import * as MachineSql from "./machine-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such machine" });

const UNASKED: Machine.Asked = {
  answer: "unasked",
  earlier: false,
  pictures: false,
  subagents: false,
  yes: undefined,
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseRef(value: unknown): Machine.Ref {
  if (!isObj(value)) throw invalid("`machine` is {id, name}");
  const { id, name } = value;
  if (typeof id !== "string" || !Machine.MACHINE_ID.test(id))
    throw invalid("`machine.id` is 8 to 64 letters, digits or dashes");
  if (typeof name !== "string" || name.trim() === "")
    throw invalid("`machine.name` is the machine's name");
  return { id, name: name.trim().slice(0, Machine.MAX_NAME) };
}

function parseBeginBody(body: unknown): Machine.BeginBody {
  if (!isObj(body)) throw invalid("The body is {nativeId, machine}");
  const { nativeId } = body;
  if (typeof nativeId !== "string" || !Machine.NATIVE_ID.test(nativeId))
    throw invalid("`nativeId` is Claude Code's session id");
  return { nativeId, machine: parseRef(body["machine"]) };
}

function parseBackBody(body: unknown): Machine.BackBody {
  const begin = parseBeginBody(body);
  const typedAgo = isObj(body) ? (body.typedAgo ?? null) : null;
  if (
    typedAgo !== null &&
    (typeof typedAgo !== "number" ||
      !Number.isSafeInteger(typedAgo) ||
      typedAgo < 0)
  )
    throw invalid("`typedAgo` is how long ago its person typed, in ms");
  return { ...begin, typedAgo };
}

function parseEndBody(body: unknown): Machine.EndBody {
  if (!isObj(body)) throw invalid("The body is {session, how}");
  const { session, how } = body;
  if (typeof session !== "string" || session === "")
    throw invalid("`session` is the session's id");
  if (how !== "ended" && how !== "away")
    throw invalid("`how` is `ended` or `away`");
  return { session, how };
}

function parseAskBody(body: unknown): Machine.AskBody {
  if (!isObj(body)) throw invalid("The body is {machine}");
  const { look, atWork, chosenAt } = body;
  if (look !== undefined && look !== true)
    throw invalid("`look` is true, or left out");
  if (atWork !== undefined && atWork !== true)
    throw invalid("`atWork` is true, or left out");
  if (chosenAt !== undefined && typeof chosenAt !== "number")
    throw invalid("`chosenAt` is a time in ms, or left out");
  return { machine: parseRef(body["machine"]), look, atWork, chosenAt };
}

/** What a yes covers besides, where a body may say it: absent is false. */
function flagOf(
  body: Record<string, unknown>,
  name: "earlier" | "pictures" | "subagents",
): boolean {
  const value = body[name];
  if (value !== undefined && typeof value !== "boolean")
    throw invalid("`" + name + "` is true or false");
  return value === true;
}

function parseAnswerBody(body: unknown): Machine.AnswerBody {
  if (!isObj(body))
    throw invalid("The body is {answer, earlier, pictures, subagents}");
  const { answer } = body;
  if (answer !== "githost" && answer !== "machine")
    throw invalid("`answer` is `githost` or `machine`");
  return {
    answer,
    earlier: flagOf(body, "earlier"),
    pictures: flagOf(body, "pictures"),
    subagents: flagOf(body, "subagents"),
  };
}

/** PATCH /machines/:id's body: what its person calls it. */
function parseNameBody(body: unknown): string {
  return RunnerOps.parseName(isObj(body) ? body["name"] : undefined);
}

/** Only the person themselves reads or answers for their machines; to anyone else there are none. */
function requirePerson(access: Account.ContextAccess): number {
  const { entity } = access.context;
  if (entity.type !== "User" || !AccountOps.isSelf(access)) throw notFound();
  return entity.accountId;
}

/**
 * POST /machines/ask, at the person's object, from one of their agents' objects (auth `machine`,
 * acting for the agent): the machine's answer, the machine kept as unasked the first time (1 W), and
 * the question put to the person in their Inbox (machine/ask queued, 1 W; one taken back for a
 * machine dropped to make room). With `look`, one that isn't kept is unasked, and nothing is written.
 * With `chosenAt`, a yes for the agent alone given since the machine was kept stands, and nothing is written either;
 * one from before is over: they've removed the machine since (githost#830). With `atWork`, a machine that's kept has
 * been used now, by the agent asking (1 W, once in USED_EVERY for each agent).
 */
function askMachine(
  access: Account.ContextAccess,
  body: Machine.AskBody,
  now: number,
): Machine.Asked {
  const { context } = access;
  if (context.entity.type !== "User") return UNASKED;
  const accountId = context.entity.accountId;
  const { chosenAt } = body;
  const before = MachineSql.selectMachine(
    context.sql,
    accountId,
    body.machine.id,
  );
  if (body.look === true && before === undefined) return UNASKED;
  const used = (machine: Machine.Val): void => {
    const agentId = agentAsking(access);
    if (body.atWork === true && agentId !== undefined)
      MachineSql.setUsed(context.sql, accountId, machine, agentId, now);
  };
  if (
    chosenAt !== undefined &&
    before !== undefined &&
    before.askedAt <= chosenAt
  ) {
    used(before);
    return askedOfKept(context, before);
  }
  const { kept } = context.storage.transactionSync(() => {
    const ensured = MachineSql.ensureMachine(
      context.sql,
      accountId,
      body.machine,
      now,
    );
    used(ensured.kept);
    // Asked as of when it was first kept, each time an agent connects from it while it's unasked: the
    // Inbox keeps one question by its event, so asking again changes nothing, and a computer kept before
    // the Inbox had its question is asked the first time it's used since.
    if (ensured.kept.answer === "unasked")
      queueAsk(
        context,
        ensured.kept,
        true,
        ensured.kept.askedAt,
        agentAsking(access),
      );
    if (ensured.evicted?.answer === "unasked")
      queueAsk(context, ensured.evicted, false, now);
    return ensured;
  });
  return {
    ...askedOfKept(context, kept),
    over: chosenAt === undefined ? undefined : true,
  };
}

/** The agent whose object asks, as auth's own seal names it. */
function agentAsking(access: Account.ContextAccess): number | undefined {
  const { caller } = access;
  if (caller.kind !== "claims") return undefined;
  const { claims } = caller.opened;
  return claims.kind === "service" && claims.acting.kind === "for"
    ? claims.acting.id
    : undefined;
}

/** Their answer for a machine they keep, as an agent's object hears it. */
function askedOfKept(
  context: Account.Context,
  kept: Machine.Val,
): Machine.Asked {
  return {
    answer: kept.answer,
    earlier: kept.earlier,
    pictures: kept.pictures,
    subagents: kept.subagents,
    yes:
      kept.answer === "githost"
        ? (MachineSql.selectMark(
            context.sql,
            context.entity.accountId,
            kept.machineId,
          ) ?? undefined)
        : undefined,
    askedAt: kept.askedAt,
    called: kept.callsItself === null ? null : kept.name,
  };
}

/** Two names a person reads as one. */
const nameRead = (name: string): string =>
  name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * Another computer they keep from before this one that goes by its name, or calls itself that and has a name of
 * theirs (`as`), if there is one (1 query). One they've named themselves is known by that, and is no second one.
 */
function anotherLike(
  { sql, entity }: Account.Context,
  machine: Machine.Val,
): Pick<MachineActor.AskMessage, "another" | "as"> {
  if (machine.callsItself !== null) return {};
  const name = nameRead(machine.name);
  const before = MachineSql.listMachines(sql, entity.accountId).filter(
    (m) => m.machineId !== machine.machineId && m.askedAt <= machine.askedAt,
  );
  if (before.some((m) => nameRead(m.name) === name)) return { another: true };
  const as = before.find(
    (m) => m.callsItself !== null && nameRead(m.callsItself) === name,
  )?.name;
  return as === undefined ? {} : { another: true, as };
}

/**
 * In the caller's transaction: the person is asked about `machine` in their Inbox, or no longer. `anew`: the question
 * stands, and says its new name without telling them again.
 */
function queueAsk(
  context: Account.Context,
  machine: Machine.Val,
  asked: boolean,
  at: number,
  agentId?: number,
  anew?: true,
): void {
  const message: MachineActor.AskMessage = {
    type: "machine/ask",
    machineId: machine.machineId,
    name: machine.name,
    asked,
    at,
    ...(agentId === undefined ? {} : { agentId }),
    ...(asked ? anotherLike(context, machine) : {}),
    ...(anew === undefined ? {} : { anew }),
  };
  // The same question already waiting to be asked is asked once.
  if (asked)
    QueueSql.ensure<MachineActor.AskMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
    });
  else
    QueueSql.enqueue<MachineActor.AskMessage>(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
    });
}

/**
 * Whose machine an agent's session is on, so who is asked about its transcripts (requirements §7).
 * A person's agent: that person. An organization's: the member who made the token it's connected
 * with, since they're who connected it; where an agent made that token, or it's gone, the person at
 * the top of the agent's chain. Never the organization: what goes up comes off a person's computer.
 */
function askedOf(access: Account.ContextAccess, agent: Account.BotDef): number {
  const { context } = access;
  const top = EndingOps.personOf(context, agent);
  if (top === agent.ownerId) return top;
  const credential = AccountOps.principalOf(access)?.credential;
  if (credential?.kind !== "token") return top;
  const by = CredentialSql.select(context.sql, {
    accountId: agent.accountId,
    tokenId: credential.id,
  })?.madeBy;
  return by == null || isAgentId(by) ? top : by;
}

/**
 * That person's answer for the machine's transcripts, and whether what was said before a yes, and the
 * pictures looked at and what subagents do after it, go too: their choice for this agent alone where they gave one, else asked of their own object now (1 call, which keeps the machine as unasked the
 * first time); kept beside the agent's sessions there. For an organization's agent they're asked
 * only while they're a member of it (its Tenant says, 1): someone who left answers for nothing
 * there, their choice included, and nothing more goes up from their machine.
 */
async function askPerson(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  askedId: number,
  machine: Machine.Ref,
): Promise<Machine.Asked> {
  const { context } = access;
  const answers =
    askedId === agent.ownerId ||
    (await AccountOps.orgStandingOf(access, agent.ownerId, askedId)).member;
  const heard: Machine.Asked = !answers
    ? UNASKED
    : await answerOf(access, agent, askedId, machine);
  MachineSql.setMachineAnswer(
    context.sql,
    agent.accountId,
    machine.id,
    askedId,
    heard.answer,
    heard.subagents,
  );
  if (heard.called !== undefined)
    MachineSql.setCalled(
      context.sql,
      agent.accountId,
      machine.id,
      askedId,
      heard.called,
    );
  return heard;
}

/**
 * Their choice for this agent alone, else their answer for the machine, and which yes it is. Their own object is
 * asked (askAt, 1 call): a machine they've removed since ends a yes (githost#830). With a no it only hears that the agent
 * is at work there, so the machine is on their list while it's in use (githost#916), and the answer doesn't wait on it. The no
 * stands, as ending it would have the agent follow a later yes for the machine, and send what they'd refused.
 */
async function answerOf(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  askedId: number,
  machine: Machine.Ref,
): Promise<Machine.Asked> {
  const choice = (): MachineSql.Chosen | undefined =>
    MachineSql.selectChoice(
      access.context.sql,
      agent.accountId,
      machine.id,
      askedId,
    );
  const before = choice();
  if (before?.answer === "machine") {
    let called: Machine.Asked["called"];
    try {
      ({ called } = await askAt(access, agent, askedId, {
        machine,
        atWork: true,
      }));
    } catch (error) {
      console.error("machine: its person hasn't heard it's in use", error);
    }
    return { ...UNASKED, answer: "machine", called };
  }
  const chosenAt = before?.answer === "githost" ? before.at : undefined;
  const asked = await askAt(access, agent, askedId, {
    machine,
    atWork: true,
    chosenAt,
  });
  // Unless they chose again meanwhile, one that's over goes as if they'd taken it back.
  if (asked.over === true && choice()?.mark === before?.mark)
    MachineSql.setChoice(
      access.context.sql,
      agent.accountId,
      machine.id,
      askedId,
      null,
      false,
      false,
      false,
      Date.now(),
    );
  // After the await: a choice given for this agent meanwhile is the answer now.
  const now = choice();
  if (now !== undefined && now.answer !== null)
    return {
      answer: now.answer,
      earlier: now.earlier,
      pictures: now.pictures,
      subagents: now.subagents,
      yes: now.answer === "githost" ? now.mark : undefined,
      called: asked.called,
    };
  return {
    ...asked,
    // One taken back since, in whatever it said, makes the machine's yes another for this agent.
    yes:
      asked.yes === undefined || now === undefined
        ? asked.yes
        : asked.yes + "." + now.mark,
  };
}

async function askAt(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  askedId: number,
  body: Machine.AskBody,
): Promise<Machine.Asked> {
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "machine",
    aud: ["auth"],
    acting: { for: agent.accountId },
    rid: access.rid,
  });
  return await MachineClient.askMachine(
    { AccountDomain: env.AccountDomain, token },
    { accountId: askedId },
    body,
  );
}

/** GET /machines: the person's machines, those waiting for their answer first. */
function listMachines(access: Account.ContextAccess): Machine.List {
  const accountId = requirePerson(access);
  return { machines: MachineSql.listMachines(access.context.sql, accountId) };
}

/**
 * PUT /machines/:id: the person's answer for a machine (1 W when it changed). Later agents on it
 * follow it, and so do the sessions already there: each append asks (askPerson).
 */
function answerMachine(
  access: Account.ContextAccess,
  machineId: string,
  body: Machine.AnswerBody,
  now: number,
): Machine.Val {
  const accountId = requirePerson(access);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const before = MachineSql.selectMachine(context.sql, accountId, machineId);
    if (before === undefined) throw notFound();
    MachineSql.setAnswer(
      context.sql,
      accountId,
      machineId,
      body.answer,
      body.earlier,
      body.pictures,
      body.subagents,
      now,
    );
    if (before.answer === "unasked") queueAsk(context, before, false, now);
    const kept = MachineSql.selectMachine(context.sql, accountId, machineId);
    if (kept === undefined) throw notFound();
    return kept;
  });
}

/**
 * PATCH /machines/:id: the person gives one of their computers a name, which only they are shown (githost#928).
 * What it calls itself stays beside it. In their audit log, as another computer's new name is.
 */
function renameMachine(
  access: Account.ContextAccess,
  machineId: string,
  name: string,
  now: number,
): Machine.Val {
  const accountId = requirePerson(access);
  const { context } = access;
  const before = MachineSql.selectMachine(context.sql, accountId, machineId);
  if (before === undefined) throw notFound();
  if (before.name === name) return before;
  AuditActs.byCaller(access, now, () => {
    MachineSql.renameMachine(context.sql, accountId, machineId, name);
    AuditSql.entry(context.sql, {
      what: "computer-name",
      who: null,
      on: { kind: "computer", id: machineId },
      before: { name: before.name },
      after: { name },
    });
    const named = MachineSql.selectMachine(context.sql, accountId, machineId);
    if (named?.answer === "unasked")
      queueAsk(context, named, true, now, named.used[0]?.agentId, true);
  });
  const kept = MachineSql.selectMachine(context.sql, accountId, machineId);
  if (kept === undefined) throw notFound();
  return kept;
}

/**
 * DELETE /machines/:id: the person takes a machine off their list, and their answer for it goes (githost#830).
 * What was sent stays. A yes for one agent alone is kept at the agent's object, and is over at that agent's next
 * piece or connection; a no there stands (answerOf). An agent that connects from it again has it kept anew, unasked.
 * In the person's audit log: the list of agents used on it goes with it, so that's what still says it was there.
 */
function removeMachine(
  access: Account.ContextAccess,
  machineId: string,
  now: number,
): void {
  const accountId = requirePerson(access);
  const { context } = access;
  AuditActs.byCaller(access, now, () => {
    const before = MachineSql.selectMachine(context.sql, accountId, machineId);
    if (before === undefined) throw notFound();
    MachineSql.deleteMachine(context.sql, accountId, machineId);
    AuditSql.entry(context.sql, {
      what: "computer",
      who: null,
      on: { kind: "computer", id: machineId },
      before: { name: before.name, kind: "used" },
      after: null,
    });
    if (before.answer === "unasked") queueAsk(context, before, false, now);
  });
}

/**
 * The person asked about this agent's machines (askedOf), signed in with a full credential, and for
 * an organization's agent still a member of it (1): their id. 404 to anyone else.
 */
async function requireAsked(access: Account.ContextAccess): Promise<number> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "user" ||
    principal.token !== null
  )
    throw notFound();
  if (
    principal.id !== entity.ownerId &&
    !(await AccountOps.orgStandingOf(access, entity.ownerId, principal.id))
      .member
  )
    throw notFound();
  return principal.id;
}

/**
 * GET /machine-choices, at an agent's object: the machines its kept sessions ran on that the caller
 * answers for, with their choice for this agent alone (1, for an organization's agent).
 */
async function listChoices(
  access: Account.ContextAccess,
): Promise<Machine.Choices> {
  const askedId = await requireAsked(access);
  return {
    machines: MachineSql.selectChoices(
      access.context.sql,
      access.context.entity.accountId,
      askedId,
    ),
  };
}

/**
 * PUT /machine-choices/:id, at an agent's object: the caller's answer for this agent alone on a
 * machine they answer for here, in place of their answer for the machine; null takes it back. Its
 * sessions there follow at once, and every append asks again (askPerson). 404 where none of its
 * kept sessions ran there with the caller asked. 1 call for an organization's agent, and 1 more to their own
 * object: for their answer for the machine when the choice is taken back, and for when it was kept, which with a yes it
 * is from now if it wasn't: a yes from before that is over (answerOf).
 */
async function setChoice(
  access: Account.ContextAccess,
  machineId: string,
  body: Machine.ChoiceBody,
  now: number,
): Promise<Machine.Choice> {
  const askedId = await requireAsked(access);
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") throw notFound();
  const shown = (): Machine.Choice => {
    const kept = MachineSql.selectChoices(
      context.sql,
      agent.accountId,
      askedId,
    ).find((m) => m.machineId === machineId);
    if (kept === undefined) throw notFound();
    return kept;
  };
  const before = shown();
  const asked = await askAt(access, agent, askedId, {
    machine: { id: machineId, name: before.name },
    // Nothing connected from it, so one they removed stays off their list, but for a yes, which is about one that's kept.
    look: body.answer === "githost" ? undefined : true,
  });
  // When the machine they chose about was kept, by their own object's clock alone: one kept later is another.
  const at = asked.askedAt ?? now;
  const follows: Pick<Machine.Asked, "answer" | "subagents"> =
    body.answer === null
      ? asked
      : {
          answer: body.answer,
          subagents: body.answer === "githost" && body.subagents,
        };
  context.storage.transactionSync(() => {
    const old = MachineSql.selectChoice(
      context.sql,
      agent.accountId,
      machineId,
      askedId,
    );
    // One from before they removed the machine is over, though nothing asked since: the same yes again is another.
    if (old !== undefined && old.at < at)
      MachineSql.setChoice(
        context.sql,
        agent.accountId,
        machineId,
        askedId,
        null,
        false,
        false,
        false,
        at,
      );
    MachineSql.setChoice(
      context.sql,
      agent.accountId,
      machineId,
      askedId,
      body.answer,
      body.earlier,
      body.pictures,
      body.subagents,
      at,
    );
    MachineSql.setMachineAnswer(
      context.sql,
      agent.accountId,
      machineId,
      askedId,
      follows.answer,
      follows.subagents,
    );
  });
  return shown();
}

function parseChoiceBody(body: unknown): Machine.ChoiceBody {
  if (!isObj(body) || !("answer" in body))
    throw invalid("The body is {answer, earlier, pictures, subagents}");
  const { answer } = body;
  if (answer !== "githost" && answer !== "machine" && answer !== null)
    throw invalid("`answer` is `githost`, `machine`, or null");
  return {
    answer,
    earlier: flagOf(body, "earlier"),
    pictures: flagOf(body, "pictures"),
    subagents: flagOf(body, "subagents"),
  };
}

export {
  answerMachine,
  askMachine,
  askPerson,
  askedOf,
  listChoices,
  listMachines,
  removeMachine,
  renameMachine,
  parseNameBody,
  parseAnswerBody,
  parseChoiceBody,
  setChoice,
  parseAskBody,
  parseBackBody,
  parseBeginBody,
  parseEndBody,
};

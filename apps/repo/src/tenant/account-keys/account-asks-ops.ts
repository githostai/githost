// Agents' asks for a key of whoever they belong to, at that person's or organization's own Tenant (githost#757): as a
// repository's asks (keys/keys-http.ts askFor), but the agent needs no repository to ask in, and what it's given it has
// wherever it works. The agent asks on its own token, at its home; whoever may save there answers (account-keys-ops.ts
// front).
//
// Subrequests: an ask, the keys object (1), the directory (1), a delivery to each told (3) and who was told kept (1);
// the rest, the keys object (1), and to show who has the key, homes elsewhere (at most MAX_HOMES).
import * as DirectoryRead from "@githost/directory/read";
import type * as Keys from "../../keys/keys.ts";
import { MAX_NEAR, keysName } from "../../keys/keys.ts";
import * as AsksTell from "../../keys/keys-asks-tell.ts";
import * as KeysClient from "../../keys/keys-client.ts";
import type * as KeysParse from "../../keys/keys-parse.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as OwnersSql from "../reach/owners-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as Waiting from "../waiting/waiting.ts";
import * as WaitingActor from "../waiting/waiting-actor.ts";
import type * as AccountKeys from "./account-keys.ts";
import * as AccountKeysOps from "./account-keys-ops.ts";

/** Most people above an agent looked through for those who may give it the key. */
const MAX_ABOVE = 10;

/** Somebody an ask may go to. */
type Person = Omit<Keys.Told, "chain">;

/** Whether `id` may save and give keys here: the person themself, or an owner of the organization. */
const mayGive = ({ entity, sql }: Tenant.Context, id: number): boolean =>
  entity.kind === "Organization"
    ? ReachSql.selectMember(sql, id)?.role === "owner"
    : id === entity.tenantId;

/**
 * Whom an ask goes to: `near`, those who answer for the agent, nearest first, and `saver`, whoever saved a key of the
 * name; each only while they may give it. Where nobody above the agent owns the organization, its first owners are
 * `near`, so no ask is kept that nobody hears of. An agent homed here may know who they are, and not who saved a key.
 */
async function hearersOf(
  context: Tenant.Context,
  agentId: number,
  saver: number | null,
): Promise<{
  readonly near: readonly Person[];
  readonly saver: Person | null;
}> {
  const { directory, sql } = context;
  const owners =
    context.entity.kind === "Organization"
      ? OwnersSql.selectOwnerIds(sql).slice(0, MAX_NEAR)
      : [];
  const [accounts, above] = await DirectoryRead.batch(directory, [
    DirectoryRead.accountsByIdsQuery([
      ...(saver === null ? [] : [saver]),
      ...owners,
    ]),
    DirectoryRead.peopleAboveQuery(agentId, MAX_ABOVE),
  ]);
  const people = (ids: readonly number[]): readonly Person[] =>
    ids.flatMap((id) => {
      const a = accounts.find(
        (row) =>
          row.id === id &&
          row.type === "User" &&
          row.revoked === 0 &&
          row.retired_at === null,
      );
      return a === undefined ? [] : [{ id, login: a.login }];
    });
  const may = (p: Person): boolean => mayGive(context, p.id);
  const near = above.map((p) => ({ id: p.id, login: p.login })).filter(may);
  return {
    near: near.length > 0 ? near : people(owners),
    saver: people(saver === null ? [] : [saver]).find(may) ?? null,
  };
}

/** POST /account-keys/asks: an agent homed here asks for a key of its person's, or its organization's. */
async function ask(
  access: Tenant.ContextAccess,
  body: ReturnType<typeof KeysParse.readAsk> & Pick<Keys.AskBody, "workRepoId">,
): Promise<Keys.AskMade> {
  const { context } = access;
  const { env, entity, sql } = context;
  const { tenantId } = entity;
  const agentId = AccountKeysOps.itself(access);
  const keys = await AccountKeysOps.keysFor(context, agentId);
  const home = { accountId: tenantId };
  const asked = await KeysClient.ask(keys, home, {
    ...body,
    ownerId: tenantId,
    tenantId,
    generation: 0,
  });
  const { told: before, ...made } = asked.ask;
  // Open already: its line went out when it was asked first. Until one of the agent's own people is told, each ask looks
  // for them again.
  if (asked.again && asked.line !== null && before.some((t) => t.chain))
    return {
      ...made,
      reached: before.filter((t) => t.chain).map((t) => t.login),
      page: asked.line.url,
    };
  const login = (id: number): string =>
    DirectorySql.selectAccount(sql, id)?.login ?? String(id);
  const org = entity.kind === "Organization";
  const { name } = asked.ask;
  const { near, saver } = await hearersOf(context, agentId, asked.saver);
  const sent = await AsksTell.tellAsk(
    env,
    {
      repo: null,
      scope: keysName(home),
      page: org
        ? "/orgs/" + encodeURIComponent(login(tenantId)) + "/settings/keys"
        : "/settings/keys",
      what: name + " from " + (org ? login(tenantId) : "you"),
    },
    asked.ask,
    login(agentId),
    near,
    saver,
    async (id) => mayGive(context, id),
  );
  WaitingActor.setKey(context, {
    agentId,
    ask: keysName(home) + "." + String(asked.ask.id),
    on: {
      account: Waiting.keyWaitsFor(sent.told),
      repoId: null,
      at: asked.ask.askedAt,
    },
  });
  await KeysClient.told(keys, home, asked.ask.id, sent);
  return {
    ...made,
    reached: sent.told.filter((t) => t.chain).map((t) => t.login),
    page: sent.line.url,
  };
}

/** GET /account-keys/asks: what agents have asked for here, oldest first. */
async function list(access: Tenant.ContextAccess): Promise<Keys.AsksAnswer> {
  const { keys, home } = await AccountKeysOps.front(access);
  return await KeysClient.asks(keys, home);
}

/** GET /account-keys/asks/:id: one, waiting or over, with the key of its name and who has it. */
async function view(
  access: Tenant.ContextAccess,
  id: number,
): Promise<AccountKeys.AskAnswer> {
  const { keys, home } = await AccountKeysOps.front(access);
  const answer = await KeysClient.askAnswer(keys, home, id);
  return {
    ...answer,
    key:
      answer.key === null
        ? null
        : await AccountKeysOps.one(access.context, answer.key),
  };
}

/** PUT /account-keys/asks/:id: give the agent the key it asked for, saving it first where there's none. */
async function answer(
  access: Tenant.ContextAccess,
  id: number,
  body: ReturnType<typeof KeysParse.readAnswer>,
): Promise<AccountKeys.View> {
  const { keys, home, by } = await AccountKeysOps.front(access);
  return await AccountKeysOps.one(
    access.context,
    await KeysClient.answer(keys, home, id, { ...body, ...by, admin: true }),
  );
}

/** DELETE /account-keys/asks/:id: say no, and why. */
async function decline(
  access: Tenant.ContextAccess,
  id: number,
  body: Keys.DeclineBody,
): Promise<void> {
  const { keys, home } = await AccountKeysOps.front(access);
  await KeysClient.decline(keys, home, id, body);
}

export { answer, ask, decline, list, view };

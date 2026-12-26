// The keys Domain's ops: saving a key and where it may go, giving an agent its use, taking it away, and
// the engine's question on every request that would carry one.
//
// Who may: Repo decides who may manage a repository's keys (keys-http.ts) and says who they are. What an
// agent may do is asked of the repository's payer's Tenant at every use and kept by nobody, so a use
// taken away, a grant narrowed or an agent cut off holds from the next request.
//
// A key an agent saved (Def's saverHome; the wiki's Secrets-variables-and-the-instance) stays that agent's, and
// the repository's: only its saver gives it, to agents whose chain includes it (requireGiver, admit), never to
// workflows or the mirror (agentsKeyRefused). Below it is asked as the key is given; a use given stands until it's
// taken away, though the user is moved from under the saver, or the saver retires. An agent that may pass its use on
// lets those below it use the key too (pass), for no longer than itself, and what's taken from it is taken from them. Its value is given again only by
// its saver, someone above it, or a person who administers the repository (replacing, requireAbove), and once the
// saver has retired they're who gives it, an agent only below itself. A person's key stays a person's: no agent
// gives it or changes it.
//
// Interleaving: each await here (a seal, the Tenant) lets other requests in. What was read before one is
// read again after it, and the write or the answer follows in the same synchronous stretch.
import { isAgentId } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import {
  KNOWN_KEYS,
  keyShapeOf,
  knownKeyByValue,
  type KnownKey,
} from "@githost/lib/known-keys";
import { canSeal, sealBox } from "@githost/lib/sealed-box";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Tenant from "../tenant/tenant.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import * as CodespacesSql from "../codespaces/codespaces-sql.ts";
import * as Keys from "./keys.ts";
import * as KeysSql from "./keys-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });
/** A refusal the pages answer in their own way, by its type: the message may be reworded. */
const refusal = (status: 409 | 422, type: string, message: string): HttpError =>
  new HttpError({ status, type, message });
const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const idOf = (context: Keys.Context, number: number): string =>
  KeyPlace.formatKeyId({ scope: Keys.keysName(context.ref), number });

const userView =
  (
    lastSent: ReadonlyMap<number, number>,
    nearer: ReadonlyMap<number, string>,
    usedIn: (agentId: number) => readonly Keys.UsedIn[] = () => [],
  ) =>
  (user: Keys.UserVal): Keys.UserView => ({
    agentId: user.agentId,
    ownerId: user.ownerId,
    fromId: user.fromId === 0 ? null : user.fromId,
    givenBy: user.givenBy,
    givenAt: user.givenAt,
    until: user.until,
    mayPassOn: user.mayPassOn,
    lastUsedAt: lastSent.get(user.agentId) ?? null,
    usedIn: usedIn(user.agentId),
    nearer: nearer.get(user.agentId) ?? null,
    there: user.there,
  });

const repoView = (row: Keys.RepoView): Keys.RepoView => ({
  repoId: row.repoId,
  givenBy: row.givenBy,
  givenAt: row.givenAt,
  until: row.until,
});

const workflowsView = (
  row: KeysSql.WorkflowsRow | undefined,
  lastUsedAt: number | undefined,
): Keys.WorkflowsView | null =>
  row === undefined
    ? null
    : {
        givenBy: row.givenBy,
        givenAt: row.givenAt,
        until: row.until,
        lastUsedAt: lastUsedAt ?? null,
      };

const mirrorView = (
  row: KeysSql.MirrorRow | undefined,
  lastUsedAt: number | undefined,
): Keys.MirrorView | null =>
  row === undefined
    ? null
    : {
        givenBy: row.givenBy,
        givenAt: row.givenAt,
        lastUsedAt: lastUsedAt ?? null,
      };

/** The latest of them, whoever it was. */
const latestOf = (sent: KeysSql.LastSent | undefined): number | null => {
  const times = Object.values(sent ?? {});
  return times.length === 0 ? null : Math.max(...times);
};

const viewOf = (
  context: Keys.Context,
  key: Keys.Val,
  users: readonly Keys.UserVal[],
): Keys.View => {
  const sent = KeysSql.selectLastSent(context.sql, key.number).get(key.number);
  const lastSent = KeysSql.selectUsersLastSent(context.sql, key.number);
  const workflows = workflowsView(
    KeysSql.selectWorkflows(context.sql, key.number).get(key.number),
    sent?.job,
  );
  const mirror = mirrorView(
    KeysSql.selectMirror(context.sql, key.number).get(key.number),
    sent?.mirror,
  );
  return {
    id: idOf(context, key.number),
    number: key.number,
    name: key.name,
    about: key.about,
    where: key.place,
    version: key.version,
    savedBy: key.savedBy,
    savedByKind: saverKind(key),
    savedAt: key.savedAt,
    changedBy: key.changedBy,
    changedAt: key.changedAt,
    lastUsedAt: latestOf(sent),
    users: users.map(
      userView(
        lastSent,
        KeysSql.selectNearer(context.sql, key.number),
        (agentId) => {
          const at = lastSent.get(agentId);
          return "repoId" in context.ref || at === undefined
            ? []
            : KeysSql.selectLastIn(
                context.sql,
                key.number,
                agentId,
                Keys.USED_IN,
                at,
              );
        },
      ),
    ),
    repositories: KeysSql.selectRepos(context.sql, key.number).map(repoView),
    lastUse: KeysSql.selectLastUse(context.sql, key.number),
    workflows,
    mirror,
    taken: takenOf(context, key.number, users.length === 0),
    restored: key.sealedAs !== undefined,
  };
};

const saverKind = (key: Keys.Def): Keys.SaverKind =>
  isAgentId(key.savedBy) ? "agent" : "person";

/** A key's entries its view reads for one act: everyone's use of it at the most it allows, its workflows' and its mirror's. */
const MAX_TAKEN_TOGETHER = Keys.MAX_USERS + Keys.MAX_REPOS + 2;

/** Everyone whose use of a key the `ended` entries, newest first, took: each once, in the order they lost it. */
function takenWith(
  ended: readonly Audit.Entry[],
): NonNullable<Keys.TakenView["all"]> {
  // An agent's kind there is the log's own word for any account; a repository's, the workflows' and the mirror's are theirs.
  const ids = (repositories: boolean): readonly number[] => [
    ...new Set(
      ended
        .toReversed()
        .flatMap(({ who }) =>
          typeof who?.id === "number" &&
          (who.kind === "repository") === repositories
            ? [who.id]
            : [],
        ),
    ),
  ];
  return { agents: ids(false), repositories: ids(true) };
}

/** The last use of key `number` that ended, as its audit log has it, and once no agent has the key, those that ended with it. */
function takenOf(
  context: Keys.Context,
  number: number,
  nobody: boolean,
): Keys.TakenView | null {
  const ended = AuditSql.endedTogether(
    context.sql,
    { kind: "key", id: idOf(context, number) },
    "key-use",
    nobody ? MAX_TAKEN_TOGETHER : 1,
  );
  const [entry] = ended;
  if (entry?.who == null) return null;
  const who: Keys.TakenView["who"] | null =
    entry.who.kind === "workflows"
      ? { kind: "workflows" }
      : entry.who.kind === "mirror"
        ? { kind: "mirror" }
        : typeof entry.who.id === "number"
          ? {
              kind: entry.who.kind === "repository" ? "repository" : "agent",
              id: entry.who.id,
            }
          : null;
  if (who === null) return null;
  return {
    who,
    all: nobody ? takenWith(ended) : undefined,
    by: entry.by?.id ?? null,
    at: entry.at,
    why: entry.from?.why === "repository-transferred" ? entry.from.why : null,
  };
}

/** Who the call is for: the person or agent Repo let manage keys, or the agent the engine names. */
function actingFor(access: Keys.ContextAccess): number {
  const claims = access.opened?.claims;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for someone",
    });
  return claims.acting.id;
}

/**
 * Who writes, as Repo's claim and its actor say: an agent, with its home, or a person. Repo let in an agent
 * only on its own credential and a person only as themselves (keys-http.ts requireSaver); anyone else isn't
 * either, and saves, gives and changes nothing.
 */
type Writer =
  | { readonly kind: "person"; readonly id: number }
  | { readonly kind: "agent"; readonly id: number; readonly home: number };

function writerOf(access: Keys.ContextAccess, body: Keys.Write): Writer {
  const id = actingFor(access);
  const by = body.actor.by;
  if (by?.id !== id)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "actor isn't who this claim acts for",
    });
  if (by.kind === "user") return { kind: "person", id };
  if (by.kind === "agent" && typeof by.owner === "number")
    return { kind: "agent", id, home: by.owner };
  throw signInNeeded("Only a person, or an agent on its own token, does this");
}

/** The refusal Repo's requirePerson answers, for what only a person, or the agent that saved the key, may do. */
const signInNeeded = (message: string): HttpError =>
  new HttpError({ status: 403, type: "sign-in-needed", message });

const PERSONS_KEY =
  "A key a person saved is a person's to give and change: not an agent's";

/** The act a transfer's or a purge's entries belong to: the one Repo says did it, or nobody named here. */
function causedBy(
  cause: Audit.Cause | null,
  now: number,
  why:
    | "repository-transferred"
    | "repository-purged"
    | "account-purged"
    | "organization-over",
  homes: readonly number[],
): AuditSql.ActParams {
  return {
    actor: {
      by: cause?.by ?? null,
      through: cause?.through ?? null,
      login: null,
    },
    now,
    ...(cause === null
      ? {}
      : { act: cause.act, admin: cause.admin, reason: cause.reason }),
    from: { act: null, why },
    homes,
  };
}

/** What says whose a repository is here: all that settling reads. */
type Home = Pick<Keys.Context, "sql" | "storage" | "ref">;

/**
 * Keep `owner` as whose the repository is, the first time this object hears of one. Its secrets may be from
 * before that, so what stands is in the owner's log from here (codespaces-sql.ts startAudit).
 */
function meet(context: Home, owner: Keys.Owner, now: number): void {
  KeysSql.putOwner(context.sql, owner, Keys.keysName(context.ref));
  // An account's secrets have been in its log since its object began (codespaces-sql.ts audit-start).
  if ("accountId" in context.ref) return;
  CodespacesSql.startAudit(context.storage, owner.tenantId, now);
}

/**
 * Whose the repository is, as Repo just said it. When it has changed hands since, every use here ends:
 * whoever has it now chose none of the agents given its keys, and that holds if it comes back too.
 * When it has a new payer (a person moved it), the saved keys go as well.
 * False when Repo said it before a transfer this object has already heard of. `cause`: the transfer's
 * act, when Repo says it; a write that gets here first can't.
 */
function settled(
  context: Home,
  owner: Keys.Owner,
  now: number,
  cause: Audit.Cause | null,
): boolean {
  const { sql, storage } = context;
  const held = KeysSql.selectOwner(sql);
  if (held === undefined) {
    meet(context, owner, now);
    return true;
  }
  if (owner.generation <= held.generation)
    return owner.generation === held.generation;
  // Both owners get a copy of what the transfer ended, each key named by its whole id: an object
  // from before the log has no scope until it's written here.
  KeysSql.putOwner(sql, held, Keys.keysName(context.ref));
  AuditSql.act(
    storage,
    causedBy(cause, now, "repository-transferred", [
      held.tenantId,
      owner.tenantId,
    ]),
    () => {
      KeysSql.deleteUsers(sql);
      // Given to the last owner's workflows, by its people.
      KeysSql.deleteAllWorkflows(sql);
      // Given to the last owner's mirror, by its people: whoever has it now sets up their own.
      KeysSql.deleteAllMirror(sql);
      // A job started under the last owner was given what that owner chose.
      KeysSql.deleteJobs(sql);
      // Asked of the last owner, by agents whoever has it now didn't choose.
      KeysSql.closeAsks(sql, now, "the repository moved to another owner");
      // Saved by the last owner's people, for their own use: they stay with them, and whoever
      // has it now saves their own. A retired agent's hand-back stays with one payer, so keeps them.
      if (held.tenantId !== owner.tenantId) {
        KeysSql.deleteSaved(sql);
        // Whoever has it now hears there are none, though none went: a word to them from an earlier time it was theirs
        // may have landed after it left.
        KeysSql.markCount(sql);
        // A repository's Codespaces secrets live here too (`r<repoId>`), set by the same people.
        CodespacesSql.deleteAll(sql);
      }
    },
  );
  KeysSql.putOwner(sql, owner, Keys.keysName(context.ref));
  return true;
}

/** Before any write: one sent before the repository changed hands is the last owner's, so it's refused. */
function settle(context: Home, owner: Keys.Owner, now: number): void {
  if (!settled(context, owner, now, null))
    throw refusal(
      409,
      "repo-moved",
      "This repository changed hands meanwhile: look again",
    );
}

/**
 * A person's or an agent's write, in one transaction with the entries that say what they changed: the
 * triggers write those, and refuse any change made outside one of these.
 */
function write<T>(
  access: Keys.ContextAccess,
  body: Keys.Write,
  now: number,
  change: () => T,
): T {
  const { context } = access;
  // The claim says who as well, and that's who a row names: an entry never says someone else.
  if (body.actor.by?.id !== actingFor(access))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "actor isn't who this claim acts for",
    });
  return context.storage.transactionSync(() => {
    settle(context, body, now);
    return AuditSql.act(
      context.storage,
      { actor: body.actor, now, homes: [body.tenantId] },
      change,
    );
  });
}

/**
 * PUT /owner, from Repo at each transfer. A repository that never saved a key has heard of no owner, so Repo
 * says who had it: with a new payer, the Codespaces secrets its last people set go here too. Its owner is kept
 * from then on, so the same move said again takes nothing the new one set.
 */
function moved(
  access: Keys.ContextAccess,
  body: Keys.MovedBody,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    if (KeysSql.selectOwner(context.sql) === undefined)
      meet(
        context,
        { tenantId: body.from, generation: body.generation - 1 },
        now,
      );
    settled(context, body, now, body.cause);
  });
}

/**
 * DELETE /, from Repo's purge, or an account's: every key, use and Codespaces secret goes, each with its entry, and those entries'
 * copies go to the owner's Tenant before the object empties. False: some haven't arrived yet, so Repo asks again. Said
 * again, it removes nothing more and writes no entry.
 */
function purged(
  access: Keys.ContextAccess,
  body: Keys.PurgeBody,
  now: number,
  why:
    | "repository-purged"
    | "account-purged"
    | "organization-over" = "repoId" in access.context.ref
    ? "repository-purged"
    : "account-purged",
): boolean {
  const { context } = access;
  const { sql, storage } = context;
  return storage.transactionSync(() => {
    if (KeysSql.selectOwner(sql) === undefined)
      meet(context, { tenantId: body.tenantId, generation: 0 }, now);
    AuditSql.act(
      storage,
      causedBy(body.cause, now, why, [
        KeysSql.selectOwner(sql)?.tenantId ?? body.tenantId,
      ]),
      () => {
        CodespacesSql.deleteAll(sql);
        KeysSql.deleteKeys(sql);
        KeysSql.deleteJobs(sql);
        KeysSql.closeAsks(
          sql,
          now,
          "repoId" in context.ref
            ? "the repository was deleted"
            : "the account was deleted",
        );
      },
    );
    // Each agent's home hears that its use is gone, or its page would go on naming a key that isn't there. An ask that
    // ended with it is told too, or it would stand among what waits for somebody for good.
    return (
      AuditSql.drained(sql) &&
      KeysSql.homesHeard(sql) &&
      !KeysSql.anyUntold(sql)
    );
  });
}

/**
 * An address no saved key goes to. A request to Claude already takes its credential from a Codespaces secret, which
 * a key saved here would never get in front of; and githost sends nobody's key to itself.
 */
function requireElsewhere(context: Keys.Context, place: KeyPlace.Place): void {
  if (place.hosts.includes(Keys.CLAUDE_HOST))
    throw new HttpError({
      status: 422,
      type: "claude-key",
      message:
        Keys.CLAUDE_HOST +
        " takes a Claude credential, which is kept as a Codespaces secret: ANTHROPIC_API_KEY",
    });
  if (toItself(context.env, place))
    throw new HttpError({
      status: 422,
      type: "own-address",
      message: "githost doesn't send keys to itself",
    });
}

/** Whether a place names a host of this githost's own, where no key or held-back secret is ever sent. */
function toItself(
  env: Pick<Keys.Context["env"], "OWN_HOSTS" | "PUBLIC_ORIGIN">,
  place: KeyPlace.Place,
): boolean {
  // Every host this instance answers on (its own, api., mcp., www., each public Worker's: OWN_HOSTS, from
  // config), and no other: a sibling under its domain (try.githost.ai beside githost.ai, staging.example.com
  // beside example.com) is another instance, with accounts of its own, kept like any service's key (#378).
  const own = ownHosts(env);
  return place.hosts.some((host) => own.has(host));
}

/** The hosts this instance answers on: PUBLIC_ORIGIN's, and every one config names in OWN_HOSTS. */
function ownHosts(
  env: Pick<Keys.Context["env"], "OWN_HOSTS" | "PUBLIC_ORIGIN">,
): ReadonlySet<string> {
  return new Set([
    new URL(env.PUBLIC_ORIGIN).hostname,
    ...(env.OWN_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== ""),
  ]);
}

async function seal(
  context: Keys.Context,
  number: number,
  place: KeyPlace.Place,
  value: string,
): Promise<string> {
  const publicKeys = context.env.KEYS_PUBLIC_KEYS;
  if (!canSeal(publicKeys))
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "This githost has nothing to seal a key with, so it can't keep one",
    });
  return await sealBox(
    publicKeys,
    KeyPlace.boxContext(idOf(context, number), place),
    value,
  );
}

/** GET /keys: every key here, with the first few who may use it. */
function list(access: Keys.ContextAccess): Keys.Answer {
  const { context } = access;
  const users = KeysSql.selectFirstUsers(
    context.sql,
    Keys.LISTED_USERS,
    Date.now(),
  );
  const lastSent = KeysSql.selectLastSent(context.sql);
  const workflows = KeysSql.selectWorkflows(context.sql);
  const mirror = KeysSql.selectMirror(context.sql);
  const repos = KeysSql.selectRepos(context.sql);
  return {
    canSave: canSeal(context.env.KEYS_PUBLIC_KEYS),
    keys: KeysSql.selectKeys(context.sql).map((key) => {
      const first = users.filter((u) => u.number === key.number);
      const sent = lastSent.get(key.number);
      return {
        id: idOf(context, key.number),
        number: key.number,
        name: key.name,
        about: key.about,
        where: key.place,
        savedBy: key.savedBy,
        savedByKind: saverKind(key),
        version: key.version,
        lastUsedAt: latestOf(sent),
        // The list says when the key was last used, not each agent: the key's own page does.
        users: first.map(
          userView(new Map(), KeysSql.selectNearer(context.sql, key.number)),
        ),
        userCount: first[0]?.count ?? 0,
        endedCount: first[0]?.ended ?? 0,
        workflows: workflowsView(workflows.get(key.number), sent?.job),
        mirror: mirrorView(mirror.get(key.number), sent?.mirror),
        repositories: repos
          .filter((r) => r.number === key.number)
          .map(repoView),
        lastUse: KeysSql.selectLastUse(context.sql, key.number),
      };
    }),
  };
}

/** The key named `name`: its number and version, 404 when there's none. */
function named(access: Keys.ContextAccess, name: string): Keys.Named {
  const found = KeysSql.selectNamed(access.context.sql, name);
  if (found === undefined) throw notFound();
  return found;
}

function view(access: Keys.ContextAccess, ref: Keys.Ref): Keys.View {
  const { context } = access;
  const key = KeysSql.selectKey(context.sql, ref);
  if (key === undefined) throw notFound();
  return viewOf(context, key, KeysSql.selectUsers(context.sql, ref));
}

/** 409 when a key has the name already, 422 when the repository has all it may. */
function requireRoomFor(sql: SqlStorage, name: string): void {
  if (KeysSql.hasName(sql, name))
    throw refusal(
      409,
      "name-taken",
      "There's already a key called " + name + " here",
    );
  if (KeysSql.countKeys(sql) >= Keys.MAX_KEYS)
    throw refusal(
      422,
      "keys-full",
      "At most " + String(Keys.MAX_KEYS) + " keys in one place",
    );
}

/**
 * POST /keys: a new key. A repository's is nobody's to use yet; an account's is given in the same write to the agents
 * and repositories the save names, each agent asked about first (its home, 1 a home). One that couldn't use it refuses
 * the save, named. 409 when the name is taken.
 */
async function save(
  access: Keys.ContextAccess,
  body: Keys.SaveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const writer = writerOf(access, body);
  const by = writer.id;
  requireElsewhere(context, body.where);
  // An agent's key goes only below it: never to workflows, which any writer's push reaches.
  if (writer.kind === "agent" && body.workflows)
    throw agentsKeyRefused("workflows");
  // Where is the agent's to say, with the check a person's answer has: a value that looks like another
  // service's key, sent somewhere that isn't that service, waits for `sure`.
  const despite =
    writer.kind === "agent"
      ? looksElsewhere(body.value, body.where)
      : undefined;
  if (despite !== undefined && !body.sure)
    throw looksRefused(despite, body.where);
  const judge = (): void => {
    requireRoomFor(sql, body.name);
  };
  judge();
  if (
    [body.reposUntil, ...body.agents.map((a) => a.until)].some(
      (until) => until !== null && until <= now,
    )
  )
    throw invalid("until: a time still to come");
  await admitToAccount(context, body.agents, null);
  const number = storage.transactionSync(() => {
    settle(context, body, now);
    return KeysSql.takeNumber(sql);
  });
  const box = await seal(context, number, body.where, body.value);
  return write(access, body, now, () => {
    judge();
    const key = KeysSql.insertKey(
      sql,
      {
        number,
        name: body.name,
        about: body.about,
        box,
        place: body.where,
        shape: keyShapeOf(body.value, body.where.hosts),
        savedBy: by,
        savedAt: now,
        saverHome: writer.kind === "agent" ? writer.home : null,
      },
      despite?.service ?? null,
    );
    if (body.workflows)
      KeysSql.putWorkflows(sql, {
        number,
        givenBy: by,
        givenAt: now,
        until: null,
      });
    for (const { agentId, ownerId, until, mayPassOn } of body.agents) {
      KeysSql.upsertUser(sql, {
        number,
        agentId,
        fromId: 0,
        ownerId,
        givenBy: by,
        givenAt: now,
        until,
        mayPassOn,
      });
      givenAsk(sql, { number, agentId }, body.name, by, now);
    }
    for (const repoId of body.repoIds)
      KeysSql.putRepo(sql, {
        number,
        repoId,
        givenBy: by,
        givenAt: now,
        until: body.reposUntil,
      });
    return viewOf(context, key, KeysSql.selectUsers(sql, { number }));
  });
}

/**
 * The service an answer's value looks like the key of, when `where` goes nowhere that service is: an agent's ask
 * can name one service and be answered with another's key, so the person sees it before the key leaves. Hosts
 * are compared whole. Undefined when it looks like no known key, or goes where its service is.
 */
function looksElsewhere(
  value: string,
  where: KeyPlace.Place,
): KnownKey | undefined {
  const known = knownKeyByValue(value);
  if (known === undefined) return undefined;
  if (where.hosts.some((host) => known.where.hosts.includes(host)))
    return undefined;
  return known;
}

const looksRefused = (known: KnownKey, where: KeyPlace.Place): HttpError =>
  refusal(
    422,
    "looks-elsewhere",
    "This looks like a key for " +
      known.service +
      "; it would go to " +
      where.hosts.join(", ") +
      ", not " +
      known.where.hosts.join(", ") +
      ". Send it again with sure: true if that's what you mean",
  );

const changedMeanwhile = (): HttpError =>
  refusal(
    409,
    "key-changed",
    "This key has changed since you looked at it: look again",
  );

/**
 * Who may change `key` (its value, where it goes, what it's for): one rule, that its saver is the changer or
 * below it. A person's key, only a person (Repo's requirePerson let them in), never an agent. An agent's key,
 * its saver; a person who administers the repository; or, "ask", whoever its saver's home says is above it now
 * (requireAbove): its chain, its person, its organization's owners. Never a sibling, nor one below it.
 */
function replacing(
  key: Keys.Val,
  writer: Writer,
  admin: boolean,
): "yes" | "ask" {
  if (key.saverHome === null) {
    if (writer.kind === "agent") throw signInNeeded(PERSONS_KEY);
    return "yes";
  }
  if (writer.id === key.savedBy) return "yes";
  if (writer.kind === "person" && admin) return "yes";
  return "ask";
}

/** What the home of the agent that saved `key` says of it, and of `above` (1). */
async function saverOf(
  context: Keys.Context,
  key: Keys.Val,
  above: number,
): Promise<Reach.KeySaverAnswer> {
  const home = key.saverHome;
  return home === null
    ? { above: false, retired: false }
    : await TenantClient.keySaver(
        await tenantAccess(context, key.savedBy),
        { tenantId: home },
        { accountId: key.savedBy, above },
      );
}

/** 403 `not-above` unless the home of the agent that saved `key` says `above` is above it now (1). */
async function requireAbove(
  context: Keys.Context,
  key: Keys.Val,
  above: number,
): Promise<void> {
  if (!(await saverOf(context, key, above)).above)
    throw new HttpError({
      status: 403,
      type: "not-above",
      message:
        "An agent's key is changed only by the agent that saved it, those above it, or a person who administers this repository",
    });
}

/**
 * PUT /keys/:number: another key under the same name, another place for it, or what it's for. Its users stay. A
 * place that takes more than before takes the key again, so nobody gets someone else's key by sending it
 * somewhere that shows it: always for a new host or header, which the box is bound to, and for more
 * requests unless it's whoever saved it. Who may: replacing(). A new value is the changer's key from then on,
 * as it would be saved: a person's, or the agent's that gave it (1 call to the saver's home when it asks).
 */
async function change(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.ChangeBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql } = context;
  const writer = writerOf(access, body);
  const by = writer.id;
  const held = KeysSql.selectKey(sql, ref);
  if (held === undefined) throw notFound();
  if (held.version !== body.version) throw changedMeanwhile();
  const asks = replacing(held, writer, body.admin) === "ask";
  const place = body.where ?? held.place;
  requireElsewhere(context, place);
  // An agent's where has the check a save of its has.
  const despite =
    writer.kind === "agent" && body.value !== null
      ? looksElsewhere(body.value, place)
      : undefined;
  if (despite !== undefined && !body.sure) throw looksRefused(despite, place);
  const id = idOf(context, ref.number);
  if (body.value === null) {
    const sameBox =
      KeyPlace.boxContext(id, place) === KeyPlace.boxContext(id, held.place);
    if (
      !sameBox ||
      (by !== held.savedBy && !KeyPlace.isWithin(held.place, place))
    )
      throw new HttpError({
        status: 422,
        type: "key-needed",
        message: "This change needs the key: paste it again with it",
      });
  }
  if (asks) await requireAbove(context, held, by);
  const box =
    body.value === null
      ? held.box
      : await seal(context, ref.number, place, body.value);
  return write(access, body, now, () => {
    const current = KeysSql.selectKey(sql, ref);
    if (current === undefined) throw notFound();
    // A new value is a version too: who saved it is as it was asked about.
    if (current.version !== body.version) throw changedMeanwhile();
    const key = KeysSql.updateKey(
      sql,
      {
        ...current,
        about: body.about ?? current.about,
        box,
        place,
        ...(body.value === null
          ? {}
          : {
              shape: keyShapeOf(body.value, place.hosts),
              savedBy: by,
              savedAt: now,
              saverHome: writer.kind === "agent" ? writer.home : null,
            }),
        // Only what decides where the key goes: its page says who to ask about that.
        ...(body.value === null && body.where === null
          ? {}
          : { changedBy: by, changedAt: now }),
      },
      despite?.service ?? null,
    );
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number: the key and everyone's use of it. The next request with it is refused. */
function remove(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (!write(access, body, now, () => KeysSql.deleteKey(context.sql, ref)))
    throw notFound();
}

/** A call of this object's to a Tenant, about `agentId`. */
async function tenantAccess(
  context: Keys.Context,
  agentId: number,
): Promise<Tenant.DomainAccess> {
  return {
    TenantDomain: context.env.TenantDomain,
    token: await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "authorize", for: agentId },
      rid: crypto.randomUUID(),
    }),
  };
}

/**
 * What the Tenant of whoever has the keys says the agent may do with them now (1, and at most 1 more there): a
 * repository's payer's, or the person's or organization's own. `repoId`: the repository it works in, for a key given
 * to that. Asked after this call and never before it, though once for every request of the agent's that waits
 * (shared.ts), so the question's name has everything it was asked about.
 */
const standing = (
  context: Keys.Context,
  tenantId: number,
  user: { readonly agentId: number; readonly ownerId: number },
  repoId: number | null = null,
): Promise<Keys.Stands> =>
  context.standings.get(
    [tenantId, user.agentId, user.ownerId, repoId ?? 0].join("/"),
    async () => {
      const { ref } = context;
      const access = await tenantAccess(context, user.agentId);
      if ("accountId" in ref)
        return await TenantClient.accountKeyStanding(
          access,
          { tenantId: ref.accountId },
          { repoId, accountId: user.agentId, homeId: user.ownerId },
        );
      const stands = await TenantClient.keyStanding(
        access,
        { tenantId },
        {
          repoId: ref.repoId,
          accountId: user.agentId,
          homeId: user.ownerId,
        },
      );
      return stands.may ? { ...stands, own: true, there: false } : stands;
    },
  );

/** What giving a key to such an agent is refused with. */
const CANT: Readonly<Record<Reach.KeyRefusal, string>> = {
  agent: "agent-ended",
  stopped: "agent-stopped",
  repository: "agent-no-access",
};

/** 422 `agent-not-theirs`: an account's key goes only to agents that answer to that person, or are the organization's. */
const NOT_THEIRS =
  "it doesn't answer to whoever has this key, so it may not use it";

const CUT_OFF: Readonly<Record<Reach.KeyRefusal, string>> = {
  agent: "this agent, or one above it, was cut off, or its access has ended",
  stopped: "this agent is stopped, and can use it again once it's started",
  repository: "this agent doesn't have access to the key's repository",
};

/** 422 `not-below`: a key an agent saved goes only to agents whose chain includes it. */
const notBelow = (): HttpError =>
  refusal(
    422,
    "not-below",
    "A key an agent saved goes only to agents below it: never to itself, an agent beside or above it, or another's",
  );

const usersFull = (): HttpError =>
  refusal(
    422,
    "users-full",
    "At most " + String(Keys.MAX_USERS) + " agents a key",
  );

/** 422 `agent-saved`: an agent's key never reaches workflows or the mirror, whoever gives it. */
const agentsKeyRefused = (to: "workflows" | "mirror"): HttpError =>
  refusal(
    422,
    "agent-saved",
    "A key an agent saved goes only to agents below it, never to this repository's " +
      to,
  );

/**
 * Who may give `key` to `agentId`: a person's key, only a person (403 sign-in-needed for an agent); an agent's
 * key, only the agent that saved it (403 `not-saver`), or once it has retired whoever may change it: those above
 * it, or a person who administers the repository (the saver's home, 1). An agent never to itself (422
 * `not-below`). Answers whose chain must hold whom, which is the payer's Tenant's to say (admit): the agent
 * giving it; null for a person.
 */
async function requireGiver(
  context: Keys.Context,
  key: Keys.Val,
  giver: Writer,
  admin: boolean,
  agentId: number,
): Promise<number | null> {
  if (key.saverHome === null) {
    if (giver.kind === "agent") throw signInNeeded(PERSONS_KEY);
    return null;
  }
  if (giver.id !== key.savedBy) {
    const saver = await saverOf(context, key, giver.id);
    const instead = saver.above || (giver.kind === "person" && admin);
    if (!saver.retired || !instead)
      throw new HttpError({
        status: 403,
        type: "not-saver",
        message:
          "A key an agent saved is given only by that agent, or once it has retired by those above it and the people who administer this repository",
      });
  }
  if (giver.kind === "person") return null;
  if (agentId === giver.id) throw notBelow();
  return giver.id;
}

/**
 * Before an agent is given a key: 422 when it may not use one here now (the payer's Tenant, 1), or isn't
 * below the agent giving it, `giver`, now (422 `not-below`); then its home hears of it first (1), so its list
 * of where the agent has keys is never one short. An account's key: its home alone (admitToAccount).
 */
async function admit(
  context: Keys.Context,
  tenantId: number,
  user: { readonly agentId: number; readonly ownerId: number },
  giver: number | null,
): Promise<void> {
  if ("accountId" in context.ref) {
    await admitToAccount(context, [user], giver);
    return;
  }
  const stands = await standing(context, tenantId, user);
  if (!stands.may)
    throw new HttpError({
      status: 422,
      type: CANT[stands.why],
      message: "It can't use this key: " + CUT_OFF[stands.why],
    });
  if (giver !== null && !stands.chain.includes(giver)) throw notBelow();
  await TenantClient.noteAgentKeys(
    await tenantAccess(context, user.agentId),
    { tenantId: user.ownerId },
    user.agentId,
    context.ref.repoId,
  );
}

/**
 * The same for an account's key and all of `users` at once, in a call to each home (at most MAX_SAVE_HOMES): the home
 * says whether each may act, and who is above it, which is all there is to ask, since a person's key is for agents
 * that answer to them and an organization's for its own. It notes the account for those it says yes to. 422 names
 * every agent that can't have it (`errors`, its id as the field), and then nothing is written.
 */
async function admitToAccount(
  context: Keys.Context,
  users: readonly { readonly agentId: number; readonly ownerId: number }[],
  giver: number | null,
): Promise<void> {
  const { ref } = context;
  if (users.length === 0) return;
  if (!("accountId" in ref))
    throw new Error("admitToAccount: not an account's keys");
  const homes = new Map<number, number[]>();
  for (const { agentId, ownerId } of users)
    homes.set(ownerId, [...(homes.get(ownerId) ?? []), agentId]);
  if (homes.size > Keys.MAX_SAVE_HOMES)
    throw invalid(
      "agents: of at most " +
        String(Keys.MAX_SAVE_HOMES) +
        " owners in one save; give it to the others afterward",
    );
  const answers = await Promise.all(
    [...homes].map(async ([ownerId, agentIds]) => ({
      ownerId,
      grants: await TenantClient.admitAccountKeys(
        await tenantAccess(context, agentIds[0] ?? 0),
        { tenantId: ownerId },
        { accountId: ref.accountId, agentIds },
      ),
    })),
  );
  const refusals = answers.flatMap(({ ownerId, grants }) =>
    grants.flatMap(({ agentId, grant }) => {
      // Its home says so first. Judged here too, since a home still on the release before answers `may` for a stranger.
      const notTheirs = grant.may
        ? ownerId !== ref.accountId && !grant.chain.includes(ref.accountId)
        : grant.why === "not-theirs";
      const why = notTheirs
        ? { code: "agent-not-theirs", message: NOT_THEIRS }
        : grant.may || grant.why === "not-theirs"
          ? undefined
          : { code: CANT[grant.why], message: CUT_OFF[grant.why] };
      return why === undefined
        ? []
        : [{ resource: "Key", field: "agents." + String(agentId), ...why }];
    }),
  );
  const [first] = refusals;
  if (first !== undefined)
    throw new HttpError({
      status: 422,
      type: first.code,
      message: "It can't use this key: " + first.message,
      errors: refusals,
    });
  if (
    giver !== null &&
    !answers.every(({ grants }) =>
      grants.every((g) => g.grant.may && g.grant.chain.includes(giver)),
    )
  )
    throw notBelow();
}

/**
 * PUT /keys/:number/users/:agentId: let an agent use the key, until a time or until it's taken away.
 * Again, it replaces what it had. 422 for an agent that couldn't use it, so the page never lists one
 * whose every use would fail. Who may: requireGiver; below the agent that gives it: admit.
 */
async function give(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.GiveBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql } = context;
  const giver = writerOf(access, body);
  const givenBy = giver.id;
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  const held = KeysSql.selectKey(sql, ref);
  if (held === undefined) throw notFound();
  const above = await requireGiver(context, held, giver, body.admin, agentId);
  await admit(
    context,
    body.tenantId,
    { agentId, ownerId: body.ownerId },
    above,
  );
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    // A new value meanwhile, from someone else: whose key it is now decides who gives it, and to whom.
    if (key.savedBy !== held.savedBy || key.saverHome !== held.saverHome)
      throw changedMeanwhile();
    const at = { number: ref.number, agentId, fromId: 0 };
    if (
      KeysSql.selectUser(sql, at) === undefined &&
      KeysSql.selectUsers(sql, ref).length >= Keys.MAX_USERS
    )
      throw usersFull();
    KeysSql.upsertUser(sql, {
      ...at,
      ownerId: body.ownerId,
      givenBy,
      givenAt: now,
      until: body.until,
      mayPassOn: body.mayPassOn,
    });
    givenAsk(sql, at, key.name, givenBy, now);
    // Given again for less than before: so is what it passed on.
    KeysSql.settlePassed(sql, ref.number, agentId);
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/**
 * PUT /keys/:number/passed/:agentId, from the passing agent's home: the agent the claim is for lets one below it use a
 * key it was given and may pass on (its use's `mayPassOn`), for no longer than it may itself. It needs no role over
 * the keys here, since it gives nothing it doesn't have. 403 `not-yours-to-pass` unless its use stands (its standing,
 * 1); then the agent as a give asks (admit, at most 2). The new user may pass it on in its turn.
 */
async function pass(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.PassBody,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql, storage } = context;
  const passer = actingFor(access);
  if (body.actor.by?.id !== passer || body.actor.by.kind !== "agent")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "actor isn't the agent this claim acts for",
    });
  if (agentId === passer) throw notBelow();
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  const owner = KeysSql.selectOwner(sql);
  const notIts = (): HttpError =>
    new HttpError({
      status: 403,
      type: "not-yours-to-pass",
      message: "You weren't given this key to pass on to other agents",
    });
  if (owner === undefined) throw notIts();
  const mine = (endedAt: number | null): Keys.UserVal | undefined =>
    KeysSql.selectStandingUse(
      sql,
      { ...ref, agentId: passer },
      Date.now(),
      endedAt,
      true,
    );
  if (mine(null) === undefined) throw notIts();
  const stands = await standing(context, owner.tenantId, {
    agentId: passer,
    ownerId: body.passerOwnerId,
  });
  if (!stands.may || !stands.own) throw notIts();
  await admit(
    context,
    owner.tenantId,
    { agentId, ownerId: body.ownerId },
    passer,
  );
  storage.transactionSync(() => {
    // As it is after those calls: taken away meanwhile, or the repository moved, it has nothing to pass.
    const use = mine(stands.endedAt);
    if (
      use === undefined ||
      KeysSql.selectOwner(sql)?.generation !== owner.generation
    )
      throw notIts();
    if (use.until !== null && body.until !== null && body.until > use.until)
      throw invalid("until: no later than your own use of it ends");
    // Moved above the agent it had the key from, and passing it back: each use would then keep the other going past the
    // time the first was given for.
    if (KeysSql.cameThrough(sql, { ...ref, agentId: passer }, agentId))
      throw new HttpError({
        status: 422,
        type: "came-from-it",
        message:
          "You have this key from that agent, so there's nothing to pass on",
      });
    if (
      KeysSql.selectUser(sql, { ...ref, agentId, fromId: passer }) ===
        undefined &&
      KeysSql.selectUsers(sql, ref).length >= Keys.MAX_USERS
    )
      throw usersFull();
    AuditSql.act(
      storage,
      { actor: body.actor, now, homes: [owner.tenantId] },
      () => {
        KeysSql.upsertUser(sql, {
          ...ref,
          agentId,
          fromId: passer,
          ownerId: body.ownerId,
          givenBy: passer,
          givenAt: now,
          until: body.until ?? use.until,
          mayPassOn: true,
        });
        const passed = KeysSql.selectKey(sql, ref);
        if (passed !== undefined)
          givenAsk(sql, { ...ref, agentId }, passed.name, passer, now);
        KeysSql.settlePassed(sql, ref.number, agentId);
      },
    );
  });
}

/** DELETE /keys/:number/passed/:agentId: what the agent the claim is for passed to that one, taken back. */
function takeBack(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  actor: Audit.Actor,
  now: number,
): void {
  const { sql, storage } = access.context;
  const passer = actingFor(access);
  const owner = KeysSql.selectOwner(sql);
  if (owner === undefined || actor.by?.id !== passer) throw notFound();
  const taken = AuditSql.act(
    storage,
    { actor, now, homes: [owner.tenantId] },
    () => KeysSql.deleteUser(sql, { ...ref, agentId }, passer),
  );
  if (!taken) throw notFound();
}

/**
 * PUT /keys/:number/repositories/:repoId, from an organization's Tenant, which says the repository is its own: any agent
 * that may write there has the key while it works there. No call: each use asks.
 */
function giveRepo(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  repoId: number,
  body: Keys.GiveRepoBody,
  now: number,
): Keys.View {
  const { context } = access;
  const { sql } = context;
  const givenBy = actingFor(access);
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    const has = KeysSql.selectRepos(sql, ref.number);
    if (
      has.length >= Keys.MAX_REPOS &&
      !has.some((given) => given.repoId === repoId)
    )
      throw refusal(
        422,
        "repositories-full",
        "At most " + String(Keys.MAX_REPOS) + " repositories a key",
      );
    KeysSql.putRepo(sql, {
      number: ref.number,
      repoId,
      givenBy,
      givenAt: now,
      until: body.until,
    });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number/repositories/:repoId: the next request with it by an agent working there is refused. */
function takeRepo(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  repoId: number,
  body: Keys.Write,
  now: number,
): void {
  const { sql } = access.context;
  if (
    !write(access, body, now, () => KeysSql.deleteRepo(sql, ref.number, repoId))
  )
    throw notFound();
}

/**
 * PUT /keys/:number/workflows: a trusted plan's CI job may use it, from its next start. Repo lets only someone
 * who may give a key give this (requirePerson), as for an agent.
 */
function giveWorkflows(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.WorkflowsBody,
  now: number,
): Keys.View {
  const { context } = access;
  const { sql } = context;
  const givenBy = actingFor(access);
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    if (key.saverHome !== null) throw agentsKeyRefused("workflows");
    KeysSql.putWorkflows(sql, {
      number: ref.number,
      givenBy,
      givenAt: now,
      until: body.until,
    });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number/workflows: a running job's next request with it is refused, and no job starts with it. */
function takeWorkflows(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (
    !write(access, body, now, () => KeysSql.deleteWorkflows(context.sql, ref))
  )
    throw notFound();
}

/**
 * PUT /keys/:number/mirror: the repository's mirror may push with it, from its next push. Repo lets only someone
 * who may give a key give this (requirePerson), as for an agent. Given again, it's the new giver's.
 */
function giveMirror(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.MirrorBody,
  now: number,
): Keys.View {
  const { context } = access;
  const { sql } = context;
  const givenBy = actingFor(access);
  return write(access, body, now, () => {
    const key = KeysSql.selectKey(sql, ref);
    if (key === undefined) throw notFound();
    if (key.saverHome !== null) throw agentsKeyRefused("mirror");
    KeysSql.putMirror(sql, { number: ref.number, givenBy, givenAt: now });
    return viewOf(context, key, KeysSql.selectUsers(sql, ref));
  });
}

/** DELETE /keys/:number/mirror: the mirror's next request with it is refused, and no push starts with it. */
function takeMirror(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  if (!write(access, body, now, () => KeysSql.deleteMirror(context.sql, ref)))
    throw notFound();
}

/**
 * GET /mirror/:name, from Repo's mirror as it's set up and as each push starts: this repository's key `name`, as
 * a stand-in takes it, where it may go, and who gave it to the mirror; all null unless it's given to the mirror now.
 */
function mirrorKey(
  access: Keys.ContextAccess,
  name: string,
): Keys.MirrorKeyAnswer {
  const { context } = access;
  const { sql } = context;
  const key = KeysSql.selectKeys(sql).find((k) => k.name === name);
  const given =
    key === undefined
      ? undefined
      : KeysSql.selectMirror(sql, key.number).get(key.number);
  return key === undefined || given === undefined
    ? { key: null, place: null, givenBy: null }
    : {
        key: heldOf(context, key),
        place: key.place,
        givenBy: given.givenBy,
      };
}

/** DELETE /keys/:number/users/:agentId: its next request with the key is refused. */
function takeAway(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  body: Keys.Write,
  now: number,
): void {
  const { context } = access;
  const taken = write(access, body, now, () =>
    KeysSql.deleteUser(context.sql, { ...ref, agentId }),
  );
  if (!taken) throw notFound();
}

/** A place among somebody's uses, as ByAnswer's `next` says it: the key's number, then the user's id. */
const BY_AFTER = /^(\d{1,16})\.(-?\d{1,16})$/;

/** GET /by/:accountId: what this account saved here and the uses it gave that stand, a page of uses. */
function by(
  access: Keys.ContextAccess,
  accountId: number,
  after: string | null,
  now: number,
): Keys.ByAnswer {
  const { sql } = access.context;
  const [, number, user] = after === null ? [] : (BY_AFTER.exec(after) ?? []);
  if (after !== null && (number === undefined || user === undefined))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be a page's next",
    });
  const uses = KeysSql.selectGivenBy(
    sql,
    accountId,
    { number: Number(number ?? 0), user: Number(user ?? 0) },
    now,
    Keys.BY_PAGE + 1,
  );
  const shown = uses.slice(0, Keys.BY_PAGE);
  const last = shown.at(-1);
  return {
    saved:
      after !== null
        ? []
        : KeysSql.selectKeys(sql).flatMap((k) =>
            k.savedBy === accountId ? [{ number: k.number, name: k.name }] : [],
          ),
    uses: shown.map(({ number, name, user, givenAt, until }) => ({
      number,
      name,
      user,
      givenAt,
      until,
    })),
    next:
      last !== undefined && uses.length > shown.length
        ? String(last.number) + "." + String(last.userId)
        : null,
  };
}

/**
 * POST /keys/take: several uses taken away at once, where a person looks over what an agent or somebody leaving
 * has, or everyone's use of one key, whoever has it by then. One that's gone already is as asked, so it's no refusal.
 */
function takeUses(
  access: Keys.ContextAccess,
  body: Keys.TakeBody,
  now: number,
): void {
  const { sql } = access.context;
  write(access, body, now, () => {
    for (const { number, user } of body.uses)
      if (user === "workflows") KeysSql.deleteWorkflows(sql, { number });
      else if (user === "mirror") KeysSql.deleteMirror(sql, { number });
      else if (user === "everyone") KeysSql.deleteUses(sql, { number });
      else KeysSql.deleteUser(sql, { number, agentId: user });
  });
}

/** GET /given-repos, from the organization's Tenant, which says who may read which of them. */
function givenRepos(access: Keys.ContextAccess, now: number): Keys.GivenRepos {
  const given = KeysSql.selectGivenRepos(
    access.context.sql,
    now,
    Keys.MAX_GIVEN_REPOS + 1,
  );
  return {
    given: given.slice(0, Keys.MAX_GIVEN_REPOS),
    more: given.length > Keys.MAX_GIVEN_REPOS,
  };
}

/** GET /agents/:agentId, from its home: what it was given here, whether or not it may use it now. */
function givenTo(
  access: Keys.ContextAccess,
  agentId: number,
  now: number,
): readonly Keys.Given[] {
  const { context } = access;
  const lastSent = KeysSql.selectAgentLastSent(context.sql, agentId);
  return KeysSql.selectUsesOf(context.sql, agentId, now, Keys.MAX_KEYS).flatMap(
    (user) => {
      const key = KeysSql.selectKey(context.sql, user);
      return key === undefined
        ? []
        : [
            {
              key: idOf(context, key.number),
              number: key.number,
              name: key.name,
              hosts: key.place.hosts,
              givenBy: user.givenBy,
              givenAt: user.givenAt,
              until: user.until,
              lastUsedAt: lastSent.get(key.number) ?? null,
            },
          ];
    },
  );
}

/**
 * GET /held, from the engine as it starts the agent's container: what the agent may use now, so each can
 * have a stand-in there. It's never taken as leave: every use is asked again. One call to the Tenant,
 * and none for an agent given nothing. An organization's: those given to the repository it works in too, and with no
 * one repository, the names of those a goal would bring it (`left`).
 */
async function held(
  access: Keys.ContextAccess,
  { repoId, homeId, among }: Keys.HeldQuery,
): Promise<Keys.HeldAnswer> {
  const { context } = access;
  const { sql } = context;
  const agentId = actingFor(access);
  const given = (endedAt: number | null): readonly Keys.UserVal[] =>
    KeysSql.selectUsesOf(sql, agentId, Date.now(), Keys.MAX_HELD + 1, endedAt);
  const at = (id: number): readonly number[] =>
    KeysSql.selectKeysAt(sql, id, Date.now());
  const nothing: Keys.HeldAnswer = { keys: [], more: false, left: [] };
  const owner = KeysSql.selectOwner(sql);
  const elsewhere = repoId === null ? among : [];
  const [first] = given(null);
  const home = first?.ownerId ?? homeId;
  const anyThere = repoId !== null && at(repoId).length > 0;
  if (
    owner === undefined ||
    home === null ||
    (first === undefined &&
      !anyThere &&
      elsewhere.every((id) => at(id).length === 0))
  )
    return nothing;
  const stands = await standing(
    context,
    owner.tenantId,
    { agentId, ownerId: home },
    anyThere ? repoId : null,
  );
  if (!stands.may) return nothing;
  const own = new Set(
    stands.own ? given(stands.endedAt).map((user) => user.number) : [],
  );
  const numbers = [
    ...new Set([
      ...own,
      ...(stands.there && repoId !== null ? at(repoId) : []),
    ]),
  ];
  const named = new Set<string>();
  const keys = numbers.slice(0, Keys.MAX_HELD).flatMap((number) => {
    const key = KeysSql.selectKey(sql, { number });
    if (key === undefined) return [];
    named.add(key.name);
    return own.has(number)
      ? [
          {
            ...heldOf(context, key),
            nearer: KeysSql.selectNearerOf(sql, { number, agentId }),
          },
        ]
      : [heldOf(context, key)];
  });
  const left: Keys.HeldLeft[] = [];
  for (const id of elsewhere)
    for (const number of at(id)) {
      const name = KeysSql.selectKey(sql, { number })?.name;
      if (name === undefined || named.has(name)) continue;
      named.add(name);
      left.push({ name, repoId: id });
    }
  return { keys, more: numbers.length > Keys.MAX_HELD, left };
}

/** PUT /nearer: which nearer keys the claim's agent started with in place of its keys here. */
function nearer(access: Keys.ContextAccess, { keys }: Keys.NearerBody): void {
  const agentId = actingFor(access);
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    for (const { number, nearer: key } of keys)
      KeysSql.setNearer(sql, { number, agentId }, key);
  });
}

const refused = (message: string): Keys.UseVerdict => ({ may: false, message });

const headerText = (h: KeyPlace.Header): string =>
  h.how === "bare" ? h.header : h.header + " (" + h.how + ")";

/** Why a request may not carry the key, in words that name where it may go: its users may know that. */
function misplaced(
  key: Keys.Val,
  request: KeyPlace.Request,
  why: KeyPlace.Refusal,
): string {
  const { hosts, headers, calls } = key.place;
  switch (why) {
    case "host":
      return key.name + " goes only to " + hosts.join(", ");
    case "header":
      return key.name + " goes only in " + headers.map(headerText).join(" or ");
    case "method":
    case "path":
      return (
        key.name +
        " isn't for " +
        request.method +
        " " +
        request.path +
        (calls === null
          ? ""
          : ". It's for " +
            calls.map((c) => c.method + " " + c.path).join(", "))
      );
  }
}

/**
 * POST /use: may each of these requests of an agent's carry its key now, and the key, sealed. The engine asks
 * before every request that would carry one and keeps no answer. One call to the Tenant at most, whatever
 * the number of uses, keys or agents; none when the rows here already refuse them all. A Tenant that can't be
 * asked is an error, so none of the requests goes anywhere.
 */
async function use(
  access: Keys.ContextAccess,
  body: Keys.UseBody,
): Promise<Keys.UseAnswer> {
  const answer = await answerUses(access, body);
  record(
    access.context,
    { kind: "agent", id: actingFor(access) },
    body.uses,
    answer,
    Date.now(),
    // A repository's own key says which repository by itself.
    "accountId" in access.context.ref ? body.repoId : null,
  );
  return answer;
}

/**
 * Why a use was refused, as the record keeps it: never the path asked for, which can carry a credential of its
 * own (key-place.ts, KeyCall), and every holder of secrets:write reads the record. The agent was told the
 * whole of it; the record says only which part of the request the key's place didn't take.
 */
function recordedWhy(key: Keys.Val, asked: Keys.Use, message: string): string {
  const verdict = KeyPlace.judge(key.place, asked);
  if (verdict.may || message !== misplaced(key, asked, verdict.why))
    return message;
  return verdict.why === "method" || verdict.why === "path"
    ? key.name + " isn't for this call"
    : message;
}

/**
 * Write each answer in the record of use, sent or refused, for a key that's here: one about a key that
 * isn't says nothing anybody could read. Its row is the hour's, by who, host and call.
 */
function record(
  context: Keys.Context,
  by: Keys.UsedBy,
  uses: readonly Keys.Use[],
  { answers }: Keys.UseAnswer,
  now: number,
  repoId: number | null = null,
): void {
  const { sql, storage } = context;
  const records: Keys.UseRecord[] = [];
  uses.forEach((asked, i) => {
    const answer = answers[i];
    const id = KeyPlace.parseKeyId(asked.key);
    if (
      answer === undefined ||
      id === undefined ||
      id.scope !== Keys.keysName(context.ref)
    )
      return;
    const key = KeysSql.selectKey(sql, { number: id.number });
    if (key === undefined) return;
    // The place's name for the call when one took it, else only the method: never the path.
    const verdict = answer.may ? KeyPlace.judge(key.place, asked) : undefined;
    records.push({
      number: id.number,
      by,
      host: asked.host,
      call: (verdict?.may === true ? verdict.call : null) ?? asked.method,
      why: answer.may ? null : recordedWhy(key, asked, answer.message),
    });
  });
  if (records.length > 0)
    storage.transactionSync(() => {
      KeysSql.recordUses(sql, records, now, now - Keys.KEEP_USED_MS, repoId);
    });
}

/** GET /keys/:number/uses?after=: the record of one key, latest first, a page at a time. */
function used(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  after: string | null,
): Keys.UsedAnswer {
  const { sql } = access.context;
  if (KeysSql.selectKey(sql, ref) === undefined) throw notFound();
  const parts = after === null ? null : /^(\d{1,16})\.(\d{1,16})$/.exec(after);
  if (parts === null && after !== null)
    throw invalid("after: a page's end, as the last page gave it");
  const rows = KeysSql.selectUsed(
    sql,
    ref,
    parts === null ? null : { hour: Number(parts[1]), row: Number(parts[2]) },
    Keys.USED_PAGE + 1,
  );
  const page = rows.slice(0, Keys.USED_PAGE);
  const end = page.at(-1)?.cursor;
  return {
    uses: page.map((r) => r.used),
    after:
      rows.length > Keys.USED_PAGE && end !== undefined
        ? String(end.hour) + "." + String(end.row)
        : null,
  };
}

async function answerUses(
  access: Keys.ContextAccess,
  { uses, repoId, homeId }: Keys.UseBody,
): Promise<Keys.UseAnswer> {
  const { context } = access;
  const { sql } = context;
  const agentId = actingFor(access);
  // One answer for a key that's gone and one that was never this agent's: it learns of neither.
  const none = refused(
    "this key was removed, or this agent may not use it anymore",
  );
  // How the agent has the key, by the rows here alone: given to it, and to the repository it works in.
  const given = (
    asked: Keys.Use,
    endedAt: number | null,
  ):
    | {
        readonly key: Keys.Val;
        readonly user: Keys.UserVal | undefined;
        readonly there: boolean;
      }
    | undefined => {
    const id = KeyPlace.parseKeyId(asked.key);
    if (id === undefined || id.scope !== Keys.keysName(context.ref))
      return undefined;
    const { number } = id;
    const key = KeysSql.selectKey(sql, { number });
    if (key === undefined) return undefined;
    const now = Date.now();
    const user = KeysSql.selectStandingUse(
      sql,
      { number, agentId },
      now,
      endedAt,
    );
    const there = repoId !== null && KeysSql.isAt(sql, number, repoId, now);
    return user === undefined && !there ? undefined : { key, user, there };
  };
  const before = uses.map((asked) => given(asked, null));
  const owner = KeysSql.selectOwner(sql);
  // An agent has one owner, so one home to ask, whichever of its uses says where; with none, its own account did.
  const home =
    before.find((held) => held?.user !== undefined)?.user?.ownerId ?? homeId;
  if (
    owner === undefined ||
    home === null ||
    before.every((held) => held === undefined)
  )
    return { answers: uses.map(() => none) };
  const stands = await standing(
    context,
    owner.tenantId,
    { agentId, ownerId: home },
    before.some((held) => held?.there === true) ? repoId : null,
  );
  if (!stands.may) {
    const cut = refused(CUT_OFF[stands.why]);
    return { answers: before.map((held) => (held === undefined ? none : cut)) };
  }
  const moved = KeysSql.selectOwner(sql)?.generation !== owner.generation;
  return {
    answers: uses.map((asked, i) => {
      const was = before[i];
      const now = given(asked, stands.endedAt);
      if (moved || was === undefined || now === undefined) return none;
      // Each way of having it counts only if it stood before the question too, which was asked about that one.
      const own =
        stands.own && now.user !== undefined && was.user?.ownerId === home;
      const there = stands.there && now.there && was.there;
      if (!own && !there) return none;
      const verdict = KeyPlace.judge(now.key.place, asked);
      return verdict.may
        ? verdictOf(now.key)
        : refused(misplaced(now.key, asked, verdict.why));
    }),
  };
}

/** A use allowed: the box, sealed to the engine, and what it was bound to. */
const verdictOf = (key: Keys.Val): Keys.UseVerdict => ({
  may: true,
  box: key.box,
  where: { hosts: key.place.hosts, headers: key.place.headers },
  ...(key.sealedAs === undefined ? {} : { sealedAs: key.sealedAs }),
});

/** A key as a container's stand-in for it needs it: never its value. */
const heldOf = (context: Keys.Context, key: Keys.Val): Keys.Held => ({
  key: idOf(context, key.number),
  name: key.name,
  shape: key.shape,
  hosts: key.place.hosts,
});

/**
 * PUT /jobs/:jobId, as Repo's ci/pump starts a job of a trusted plan: the saved keys a person gave to
 * workflows that its workflow names (all of those for `names: null`), less those a workflow secret of the
 * same name already gives it, which win and are answered as `shadowed`. A key given only to agents reaches no
 * job. Written whether or not any is named, so a repeat is the same. Not an entry in the audit log:
 * it follows from who may push the workflow, which is recorded there, and the run records the job.
 */
function startJob(
  access: Keys.ContextAccess,
  jobId: number,
  body: Keys.JobBody,
  now: number,
): Keys.JobAnswer {
  const { context } = access;
  const { sql } = context;
  const secrets = new Set(body.secrets);
  const named = (name: string): boolean =>
    body.names === null || body.names.includes(name);
  // Only keys a person gave to workflows, still: a key given to one agent reaches no workflow.
  const given = KeysSql.selectWorkflows(sql);
  const live = (number: number): boolean => {
    const row = given.get(number);
    return row !== undefined && (row.until === null || row.until > now);
  };
  const saved = KeysSql.selectKeys(sql).filter(
    (key) => live(key.number) && named(key.name),
  );
  const keys = saved
    .filter((key) => !secrets.has(key.name))
    .slice(0, Keys.MAX_HELD);
  context.storage.transactionSync(() => {
    KeysSql.putJob(
      sql,
      jobId,
      body.endsAt,
      keys.map((key) => key.number),
      now,
    );
  });
  return {
    keys: keys.map((key) => heldOf(context, key)),
    shadowed: saved
      .filter((key) => secrets.has(key.name))
      .map((key) => key.name),
  };
}

/** DELETE /jobs/:jobId: the job is over or stopped, and its next use fails. */
function endJob(access: Keys.ContextAccess, jobId: number): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    KeysSql.deleteJob(context.sql, jobId);
  });
}

/**
 * POST /use for a CI job's container: each use alone, judged by the job's row as it is now (still there,
 * not past its end, naming the key) and by where the key may go. No Tenant is asked: Repo decided the job
 * may have them when it started it.
 */
function jobUse(
  access: Keys.ContextAccess,
  body: Keys.JobUseBody,
  now: number,
): Keys.UseAnswer {
  const answer = answerJobUses(access, body, now);
  record(access.context, { kind: "job", id: body.job }, body.uses, answer, now);
  return answer;
}

function answerJobUses(
  access: Keys.ContextAccess,
  { job, uses }: Keys.JobUseBody,
  now: number,
): Keys.UseAnswer {
  const { context } = access;
  const { sql } = context;
  const mine = KeysSql.selectJobKeys(sql, job, now);
  const none = refused("this job may not use this key, or has ended");
  return {
    answers: uses.map((asked) => {
      const id = KeyPlace.parseKeyId(asked.key);
      if (
        id === undefined ||
        id.scope !== Keys.keysName(context.ref) ||
        !mine.has(id.number)
      )
        return none;
      const key = KeysSql.selectKey(sql, { number: id.number });
      if (key === undefined) return none;
      const verdict = KeyPlace.judge(key.place, asked);
      return verdict.may
        ? verdictOf(key)
        : refused(misplaced(key, asked, verdict.why));
    }),
  };
}

/**
 * POST /use for the repository's mirror (the engine's `mirror-key` claim): each use alone, answered only for a
 * key of this object's own repository that's given to the mirror as it's asked, and by where the key may go. A
 * key of another repository's is never answered here, whatever its id says. No Tenant is asked: Repo's
 * mirror checked who set it up as the push started, and taking the key away refuses the next request.
 */
function mirrorUse(
  access: Keys.ContextAccess,
  body: Keys.MirrorUseBody,
  now: number,
): Keys.UseAnswer {
  const { context } = access;
  const answer = answerMirrorUses(access, body);
  record(
    context,
    {
      kind: "mirror",
      id: "repoId" in context.ref ? context.ref.repoId : body.mirror,
    },
    body.uses,
    answer,
    now,
  );
  return answer;
}

function answerMirrorUses(
  access: Keys.ContextAccess,
  { mirror, uses }: Keys.MirrorUseBody,
): Keys.UseAnswer {
  const { context } = access;
  const { sql } = context;
  const given = KeysSql.selectMirror(sql);
  const none = refused("this key isn't given to this repository's mirror");
  return {
    answers: uses.map((asked) => {
      const id = KeyPlace.parseKeyId(asked.key);
      if (
        // Another repository's mirror: never this one's keys, whatever object it reached.
        !("repoId" in context.ref) ||
        mirror !== context.ref.repoId ||
        id === undefined ||
        id.scope !== Keys.keysName(context.ref) ||
        !given.has(id.number)
      )
        return none;
      const key = KeysSql.selectKey(sql, { number: id.number });
      if (key === undefined) return none;
      const { hosts, headers } = key.place;
      const verdict = KeyPlace.judge(key.place, asked);
      return verdict.may
        ? { may: true, box: key.box, where: { hosts, headers } }
        : refused(misplaced(key, asked, verdict.why));
    }),
  };
}

/**
 * POST /asks: the agent the claim is for asks for a key it lacks. One open ask an agent and name (asked again,
 * it replaces the last), at most MAX_ASKS here. 409 when it may use a key of that name already.
 */
function ask(
  access: Keys.ContextAccess,
  body: Keys.AskBody & Keys.Owner,
  now: number,
): Keys.Asked {
  const { context } = access;
  const { sql, storage } = context;
  const agentId = actingFor(access);
  requireElsewhere(context, body.where);
  return storage.transactionSync(() => {
    settle(context, body, now);
    const held = KeysSql.selectKeys(sql).find((k) => k.name === body.name);
    if (
      held !== undefined &&
      KeysSql.selectStandingUse(sql, { number: held.number, agentId }, now) !==
        undefined
    )
      throw refusal(409, "has-it", "It may use " + body.name + " here already");
    const again = KeysSql.selectAskBy(sql, agentId, body.name) !== undefined;
    if (!again && KeysSql.countAsksBy(sql, agentId) >= Keys.MAX_AGENT_ASKS)
      throw refusal(
        422,
        "asks-full",
        "This agent has " +
          String(Keys.MAX_AGENT_ASKS) +
          " asks waiting here already: ask again once one is answered",
      );
    if (!again && KeysSql.countAsks(sql) >= Keys.MAX_ASKS)
      throw refusal(
        422,
        "asks-full",
        "There are " +
          String(Keys.MAX_ASKS) +
          " asks waiting here already: ask again once one is answered",
      );
    const asked = KeysSql.putAsk(sql, {
      agentId,
      ownerId: body.ownerId,
      name: body.name,
      place: body.where,
      why: body.why,
      askedAt: now,
      workRepoId: body.workRepoId,
    });
    return {
      ask: asked,
      again,
      // A person's key of that name: they're the first to ask. An agent's is given only by that agent.
      saver:
        held !== undefined && held.saverHome === null ? held.savedBy : null,
      line: KeysSql.selectAskLine(sql, asked.id),
    };
  });
}

/**
 * PUT /asks/:id/told: who was told of the ask, and where, kept so its answer settles their lines. Those told an
 * earlier time stay, though nobody told them now: the ask still waits among theirs.
 */
function told(
  access: Keys.ContextAccess,
  id: number,
  body: Keys.ToldBody,
): void {
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    const asked = KeysSql.selectAsk(sql, id);
    if (asked === undefined) throw notFound();
    const now = body.told.slice(0, Keys.MAX_TOLD);
    const before = asked.told.filter((t) => !now.some((n) => n.id === t.id));
    KeysSql.setTold(
      sql,
      id,
      [...now, ...before].slice(0, Keys.MAX_LINES),
      body.line,
    );
  });
}

/** An ask with what githost knows of its name, so a person isn't led to send a key where it doesn't go. */
function askView(asked: Keys.Ask): Keys.AskView {
  const known = KNOWN_KEYS.find((k) => k.name === asked.name);
  return {
    ...asked,
    usual:
      known === undefined
        ? null
        : { service: known.service, hosts: known.where.hosts },
    usualHosts:
      known !== undefined &&
      asked.place.hosts.every((host) => known.where.hosts.includes(host)),
  };
}

/** GET /asks: what agents have asked for, oldest first. */
function asks(access: Keys.ContextAccess): Keys.AsksAnswer {
  return { asks: KeysSql.selectAsks(access.context.sql).map(askView) };
}

/**
 * GET /asks/:id: one, waiting or over, and the key of its name there is now: whether the agent has it, and what became
 * of it in its machine, are in that key's `users`.
 */
function askAnswer(access: Keys.ContextAccess, id: number): Keys.AskAnswer {
  const { context } = access;
  const { sql } = context;
  const open = KeysSql.selectAsk(sql, id);
  const ended = open === undefined ? KeysSql.selectAskOver(sql, id) : undefined;
  const asked = open ?? ended?.ask;
  if (asked === undefined) throw notFound();
  const key = KeysSql.selectKeys(sql).find((k) => k.name === asked.name);
  return {
    ask: askView(asked),
    over: ended?.over ?? null,
    key:
      key === undefined
        ? null
        : viewOf(
            context,
            key,
            KeysSql.selectUsers(sql, { number: key.number }),
          ),
  };
}

/**
 * DELETE /asks/:id: declined, by the person the claim is for, who may say why. The agent hears of it, and those told
 * have it settled, from this object's alarm (keys-asks-tell.ts). The agent's next ask for it is a new one.
 */
function decline(
  access: Keys.ContextAccess,
  id: number,
  { because }: Keys.DeclineBody,
  now: number,
): void {
  const { sql, storage } = access.context;
  const by = actingFor(access);
  const over = { at: now, by, given: false, because };
  if (!storage.transactionSync(() => KeysSql.endAsk(sql, id, over)))
    throw notFound();
}

/**
 * DELETE /asks/:id/agent: the agent the claim is for has ended, and so has what it asked for. Kept as ended by the agent
 * itself, so its page can say that nobody answered. One that's over already stays as it ended.
 */
function askerGone(access: Keys.ContextAccess, id: number, now: number): void {
  const { sql, storage } = access.context;
  const by = actingFor(access);
  storage.transactionSync(() => {
    const asked = KeysSql.selectAsk(sql, id);
    if (asked === undefined) return;
    if (asked.agentId !== by) throw notFound();
    KeysSql.endAsk(sql, id, { at: now, by, given: false, because: null });
  });
}

/**
 * In the write that gives an agent a key called `name`, however it's given: its ask for one is over, and its home is
 * told it asked, so the agent hears once it has the key.
 */
function givenAsk(
  sql: SqlStorage,
  user: { readonly number: number; readonly agentId: number },
  name: string,
  by: number,
  now: number,
): void {
  const asked = KeysSql.selectAskBy(sql, user.agentId, name);
  if (asked === undefined) return;
  KeysSql.sayAsked(sql, user, asked.ownerId);
  KeysSql.endAsk(sql, asked.id, { at: now, by, given: true, because: null });
}

/** PUT /keys/:number/users/:agentId/there: what became of the key in the machine of the agent the claim is for. */
function there(
  access: Keys.ContextAccess,
  ref: Keys.Ref,
  agentId: number,
  notSet: Keys.There["notSet"],
  now: number,
): void {
  if (actingFor(access) !== agentId) throw notFound();
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    KeysSql.setThere(sql, { ...ref, agentId }, { at: now, notSet });
  });
}

/**
 * PUT /asks/:id: a person answers an ask by giving the agent the key. A key of that name saved already is
 * given as it is, and `value` is refused (its own page changes it). Otherwise `value` saves it, at `where`,
 * which the person says (never the ask's alone), and the agent's use comes with it in the same write, so neither is ever there without the
 * other. Either way the ask is over (givenAsk).
 */
async function answer(
  access: Keys.ContextAccess,
  id: number,
  body: Keys.AnswerBody,
  now: number,
): Promise<Keys.View> {
  const { context } = access;
  const { sql, storage } = context;
  const by = actingFor(access);
  if (writerOf(access, body).kind !== "person")
    throw signInNeeded("A person answers an agent's ask");
  if (body.until !== null && body.until <= now)
    throw invalid("until: a time still to come");
  const asked = KeysSql.selectAsk(sql, id);
  if (asked === undefined) throw notFound();
  const user = { agentId: asked.agentId, ownerId: asked.ownerId };
  const held = KeysSql.selectKeys(sql).find((k) => k.name === asked.name);
  if (held !== undefined) {
    if (body.value !== null)
      throw refusal(
        409,
        "name-taken",
        "There's already a key called " +
          asked.name +
          " here: give that one, or change it on its page",
      );
    return await give(
      access,
      { number: held.number },
      asked.agentId,
      { ...body, ownerId: asked.ownerId },
      now,
    );
  }
  if (body.value === null)
    throw refusal(
      422,
      "key-needed",
      "No key called " + asked.name + " is saved here: paste it to give it",
    );
  const value = body.value;
  // Where a person's key goes is theirs to say as they give it: the ask's place is the agent's, and a
  // familiar name can come with an address that isn't the service's. The page may fill it in from the ask;
  // the person sends it.
  const where = body.where;
  if (where === null)
    throw invalid(
      "where: where this key may go, said by you; the ask's is only the agent's suggestion",
    );
  requireElsewhere(context, where);
  // Sent on despite looking like another service's key: said in the key's audit entry, as the person's choice.
  const despite = looksElsewhere(value, where);
  if (despite !== undefined && !body.sure) throw looksRefused(despite, where);
  requireRoomFor(sql, asked.name);
  await admit(context, body.tenantId, user, null);
  const number = storage.transactionSync(() => {
    settle(context, body, now);
    return KeysSql.takeNumber(sql);
  });
  const box = await seal(context, number, where, value);
  return write(access, body, now, () => {
    requireRoomFor(sql, asked.name);
    if (KeysSql.selectAsk(sql, id) === undefined) throw notFound();
    const key = KeysSql.insertKey(
      sql,
      {
        number,
        name: asked.name,
        about: asked.why,
        box,
        place: where,
        shape: keyShapeOf(value, where.hosts),
        savedBy: by,
        savedAt: now,
        // A person's answer (Repo's requirePerson): their key.
        saverHome: null,
      },
      despite?.service ?? null,
    );
    KeysSql.upsertUser(sql, {
      number,
      agentId: asked.agentId,
      fromId: 0,
      ownerId: asked.ownerId,
      givenBy: by,
      givenAt: now,
      until: body.until,
      mayPassOn: body.mayPassOn,
    });
    givenAsk(sql, { number, agentId: asked.agentId }, asked.name, by, now);
    return viewOf(context, key, KeysSql.selectUsers(sql, { number }));
  });
}

export {
  askAnswer,
  by,
  settle,
  actingFor,
  answer,
  ask,
  asks,
  change,
  askerGone,
  decline,
  endJob,
  give,
  giveMirror,
  giveRepo,
  givenRepos,
  givenTo,
  giveWorkflows,
  held,
  jobUse,
  list,
  mirrorKey,
  mirrorUse,
  moved,
  named,
  pass,
  purged,
  remove,
  save,
  startJob,
  takeAway,
  takeBack,
  takeMirror,
  takeRepo,
  takeUses,
  takeWorkflows,
  toItself,
  nearer,
  there,
  told,
  use,
  used,
  view,
  write,
};

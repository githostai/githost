// Who is making a change to an account here (@githost/lib/audit): the request's caller, or, for what
// a queued step or another object's act does, who began it and why. An entry is written in the
// change's transaction, or the change fails; a copy of each goes to the account's home Tenant (its
// owner's for an agent: an organization's own for an organization's agent), where the organization
// and the timeline read it (githost's wiki, How-the-audit-log-works).
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Account from "../account/account.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as AuditActor from "./audit-actor.ts";

/** The account's home Tenant, where every entry's copy goes. */
const homesOf = (context: Account.Context): readonly number[] => [
  StreamOps.homeOf(context.entity),
];

/** The account itself, signed in: what it does with its own credential. */
function selfActor(entity: Account.Val): Audit.Actor {
  return {
    by: {
      kind: entity.type === "Bot" ? "agent" : "user",
      id: entity.accountId,
      owner: entity.type === "Bot" ? entity.ownerId : null,
      chain: [],
    },
    through: { kind: "signed-in", id: null, session: null },
    login: entity.login,
  };
}

/**
 * Who the audit log says acts: the seal's principal; for a raw credential (the account's own, which
 * the route checks before it acts), this account, signed in; nobody for anonymous work. It carries how they were
 * let in (AccountOps.letInAsAdmin), so an act is marked a site administrator's with nothing said by its route.
 */
function actorOf(access: Account.ContextAccess): Audit.Actor {
  const { caller, context } = access;
  if (caller.kind === "claims")
    return { ...Audit.actorOf(caller.opened), admitted: access.admitted };
  if (caller.kind === "anonymous") return Audit.NOBODY;
  return selfActor(context.entity);
}

/** Who acts, as another object is told it: without how this one let them in. */
function sentActorOf(access: Account.ContextAccess): Audit.Actor {
  const { by, through, login } = actorOf(access);
  return { by, through, login };
}

/**
 * What an actor acted on, as whatever they make keeps it (Token's madeWith and madeWithId): the kind of
 * credential, and with "token" that token's id, or with "connector" the connection's, at its own account.
 * Both null for nobody.
 */
interface Maker {
  readonly madeWith: string | null;
  readonly madeWithId: string | null;
}

const makerOf = ({ through }: Audit.Actor): Maker => ({
  madeWith: through?.kind ?? null,
  madeWithId:
    through?.kind === "token" || through?.kind === "connector"
      ? through.id
      : null,
});

/** An act: who, when, and what else it says. */
interface ActParams {
  readonly actor: Audit.Actor;
  readonly now: number;
  /** Undefined: as the actor was let in. Said where it's known otherwise: a cause from another object. */
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** The act this is part of (a rotation's two halves, another object's). Undefined: a new one. */
  readonly act?: string | undefined;
  /** Why a site administrator does it. Undefined: as the actor's request said. */
  readonly reason?: string | undefined;
}

/** Run `change` in one transaction with this act in force; its copies queued with it. The one way auth runs an act. */
function act<T>(
  context: Account.Context,
  params: ActParams,
  change: () => T,
): T {
  const { admitted } = params.actor;
  return AuditSql.act(
    context.storage,
    {
      ...params,
      admin: params.admin ?? admitted?.onlyAsAdmin,
      reason: params.reason ?? admitted?.reason,
      homes: homesOf(context),
    },
    () => {
      const result = change();
      AuditActor.queue(context.sql, params.now);
      return result;
    },
  );
}

/** Run `change` in one transaction, as the request's caller, or as part of the press it follows from; its copies queued with it. */
function byCaller<T>(
  access: Account.ContextAccess,
  now: number,
  change: () => T,
): T {
  // A program's start: its person's press, which began it.
  if (access.press !== undefined)
    return following(
      access.context,
      now,
      "program-started",
      change,
      access.press,
    );
  return act(access.context, { actor: actorOf(access), now }, change);
}

/**
 * Run `change` in one transaction, following from an act begun elsewhere (another account's stop, a
 * budget spent): by whom and in which act, where it's known.
 */
function following<T>(
  context: Account.Context,
  now: number,
  why: Audit.Why,
  change: () => T,
  cause: Audit.Cause | null = null,
): T {
  return act(
    context,
    {
      actor: {
        by: cause?.by ?? null,
        through: cause?.through ?? null,
        login: null,
      },
      now,
      admin: cause?.admin,
      act: cause?.act,
      reason: cause?.reason,
      // What it's part of has the same act id, so there's no other act to name.
      from: { act: null, why },
    },
    change,
  );
}

/**
 * Run `change` under the act in force, in the caller's transaction; outside one, in an act of its own,
 * by `actor`, following `why`: work a queued step or another object's word does, where who began it is
 * known but not their credential.
 */
function within<T>(
  context: Account.Context,
  now: number,
  actor: Audit.Actor,
  why: Audit.Why,
  change: () => T,
): T {
  if (AuditSql.currentCause(context.sql) !== null) return change();
  const result = AuditSql.actWithin(
    context.sql,
    { actor, now, from: { act: null, why }, homes: homesOf(context) },
    change,
  );
  AuditActor.queue(context.sql, now);
  return result;
}

export type { ActParams, Maker };
export {
  act,
  actorOf,
  byCaller,
  following,
  makerOf,
  selfActor,
  sentActorOf,
  within,
};

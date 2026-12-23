// The Tenant Domain's entity (backend-types): an owner's hub, one per User or Organization, named
// `t<accountId>`. Agents have no Tenant: an agent's home, and the Tenant of the repositories it
// owns, is its owner's (ARCHITECTURE.md, "Who owns which data").

import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Reach from "./reach/reach.ts";
import type { RoleAskers } from "./reach/reach-askers.ts";
import type { Reads } from "@githost/directory/d1";

/** The address of a Tenant: the User's or Organization's account id. */
interface TenantRef {
  readonly tenantId: number;
}

/** Only people and organizations own a Tenant. */
type TenantKind = "User" | "Organization";

/** What defines a Tenant. It's constructed from Account's `account/created` fact, or by Account's create. */
interface TenantDef extends TenantRef {
  readonly kind: TenantKind;
}

/**
 * What Account's create sends: the Def, and an organization's first owner (the person creating it),
 * written in the same transaction, so an org never exists without an owner. Null for a person.
 */
interface TenantConstruct extends TenantDef {
  readonly firstOwner: number | null;
  /**
   * An organization created with no owner, said so explicitly: the instance's own org (account 1),
   * which no person founded. Its owner routes answer 403 until an owner is added by an admin path.
   * Only with `firstOwner: null` and kind Organization.
   */
  readonly ownerless?: boolean | undefined;
}

/** A Tenant as stored. */
interface TenantVal extends TenantDef {
  readonly createdAt: number;
}

/**
 * What a client needs to call a Tenant (backend-client): the namespace, and the seal the caller
 * minted for this one call (its purpose and `aud: ["t<id>"]`), or a principal's seal.
 */
interface TenantDomainAccess {
  /** The namespace binding, as far as the client uses it (env.TenantDomain satisfies it). */
  readonly TenantDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
  /** Why a site administrator does it, in their words, where the call is theirs and they said. */
  readonly reason?: string | undefined;
}

/**
 * An organization an owner deleted and can still restore, as its auth Account sent it
 * (`account/deletion`, githost/githost#362): when, by whom, and until when.
 */
interface TenantDeletion {
  readonly at: number;
  readonly by: number;
  readonly until: number;
}

/**
 * What the Domain keeps between units of work (backend-types): what every aspect's ops read and
 * write. Never a directory Reads, which would carry one unit's session into the next.
 */
interface TenantKept {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The entity row and its epoch; aspects reassign it after a write that changes it. */
  entity: TenantVal & {
    readonly epoch: number;
    /** Undefined while the organization stands. */
    readonly deletion: TenantDeletion | undefined;
  };
  /** Set while a queue message runs (lib/queue.ts). */
  activeStream: AbortController | undefined;
  /** The repositories that may hold a role this Tenant answered (reach-askers-ops.ts). */
  readonly askers: RoleAskers;
}

/**
 * One unit of work's context (a fetch, or an actor-queue message): the kept state, and the unit's
 * one directory Reads (packages/directory d1.ts), made as it starts and never kept past it.
 */
interface TenantContext extends TenantKept {
  readonly directory: Reads;
}

/** A Context and the claims the request carried (undefined: anonymous). */
interface TenantContextAccess {
  readonly context: TenantContext;
  readonly opened: OpenedClaims | undefined;
  /** Why a site administrator does it, in their words, as the front that let them in passed it on. */
  readonly reason?: string | undefined;
}

/** `GET /`: the entity, and an org's base role (null: none, and always for a person). */
interface TenantAnswer extends TenantVal {
  readonly base: Reach.Role | null;
}

/** The name a Tenant's object is addressed by. */
function tenantObjectName(ref: TenantRef): string {
  return "t" + String(ref.tenantId);
}

const TENANT_KINDS: readonly TenantKind[] = ["User", "Organization"];

function isTenantKind(v: unknown): v is TenantKind {
  return (
    typeof v === "string" && (TENANT_KINDS as readonly string[]).includes(v)
  );
}

/** GET /removal: whether the organization is deleted, and the first of the repositories still listed here. */
interface TenantRemoval {
  readonly deletion: { readonly at: number; readonly until: number } | null;
  readonly repos: readonly number[];
}

/** POST /org-removed: `going` while somebody's home hasn't heard; `gone`: nothing is left here. */
interface TenantGoneAnswer {
  readonly answer: "going" | "gone";
}

export type {
  TenantGoneAnswer as GoneAnswer,
  TenantRemoval as Removal,
  TenantRef as Ref,
  TenantKind as Kind,
  TenantDef as Def,
  TenantDeletion as Deletion,
  TenantConstruct as Construct,
  TenantVal as Val,
  TenantAnswer as Answer,
  TenantDomainAccess as DomainAccess,
  TenantContext as Context,
  TenantKept as Kept,
  TenantContextAccess as ContextAccess,
};
export {
  TENANT_KINDS as KINDS,
  isTenantKind as isKind,
  tenantObjectName as objectName,
};

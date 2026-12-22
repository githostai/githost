// Who changes how someone signs in, as the statements that make the change carry it (signin-d1.ts). Apart from
// signin-changes.ts, which takes the change on to an Account, since every sign-in makes one of these.
import type * as Audit from "@githost/lib/audit";

/** An audit act, but for its version, and why a site administrator did it, in their words (githost#766). */
type SignInAct = Omit<Audit.Act, "v"> & {
  readonly reason?: string | undefined;
};

/**
 * An act by a person, on their own account: signed in themselves, or in a browser their full-access token
 * `tokenId` opened.
 */
const byPerson = (
  accountId: number,
  now: number,
  tokenId: string | null,
  why: Audit.Why | null = null,
): SignInAct => ({
  act: crypto.randomUUID(),
  at: now,
  by: { kind: "user", id: accountId, owner: null, chain: [] },
  admin: false,
  through:
    tokenId === null
      ? { kind: "signed-in", id: null, session: null }
      : { kind: "token", id: tokenId, session: null },
  from: why === null ? null : { act: null, why },
});

/** An act by a site administrator, `actor` as their request's seal has them. */
const byAdmin = (
  actor: Audit.Actor,
  now: number,
  why: Audit.Why | null = null,
  reason?: string | undefined,
): SignInAct => ({
  act: crypto.randomUUID(),
  at: now,
  reason,
  by: actor.by,
  admin: true,
  through: actor.through,
  from: why === null ? null : { act: null, why },
});

export type { SignInAct };
export { byAdmin, byPerson };

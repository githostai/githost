// The codespaces aspect's types (codespaces-ops.ts): what a front sends auth's POST /codespaces/claim and
// what it answers. Types only, so a front importing the client brings none of auth's storage with it.

import type * as Audit from "@githost/lib/audit";

interface ClaimBody {
  /**
   * What the claim is for, and what a refusal names: an account's Codespaces secrets, or an organization's Actions
   * secrets or variables (#204), which the same people manage and its keys objects keep.
   */
  readonly for: "codespaces" | "actions" | "variables";
  /** The secret a write names (its value, selection or removal), upper-cased; absent for a read or a list. */
  readonly name?: string;
  readonly write: boolean;
}

interface ClaimAnswer {
  /** auth's `codespaces` claim for this account, for its keys object: as long-lived as this request. */
  readonly token: string;
  /** Who asked, as the audit log says it: every write carries it, for the entry written with the change. */
  readonly actor: Audit.Actor;
}

export type { ClaimAnswer, ClaimBody };

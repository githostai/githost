// The removal aspect's types: a person nobody ever used, taken away by a site administrator
// (githost#320). The Account carries it to the end from its own queue (removal-ops.ts).
import type * as Audit from "@githost/lib/audit";

/** What's next (migrations/removal/0001). Only 'directory' may still leave the account as it was. */
type RemovalStep = "directory" | "signin" | "record" | "invitations" | "done";

/** A removal under way, or finished. */
interface RemovalVal {
  readonly step: RemovalStep;
  /** The administrator's act: who, and the id its entries here and in their own log share. */
  readonly cause: Audit.Cause;
}

/** DELETE /: `removed` false while a step that failed is still to be done; it's done from the queue. */
interface RemovalAnswer {
  readonly removed: boolean;
}

/** POST /removed: what the administrator's own audit log says of an account that's gone. */
interface RemovalRecord {
  readonly accountId: number;
  readonly login: string;
  readonly cause: Audit.Cause;
}

export type {
  RemovalStep as Step,
  RemovalVal as Val,
  RemovalAnswer as Answer,
  RemovalRecord as Record,
};

// Why a person's own codespace is shut to them, as auth has it (codespace.ts shutBy) and its queue is told.

/** Their access to its repository ended; or it's locked: they signed out everywhere, or the token that made it was revoked. */
export type CodespaceShut = "access-ended" | "locked";

export const isCodespaceShut = (v: unknown): v is CodespaceShut =>
  v === "access-ended" || v === "locked";

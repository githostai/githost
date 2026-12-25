// More people who aren't signed in are reading a repository than its engine has places for, and this read was turned
// away (engine's visitor-line.ts). Read from the error's fields, not `instanceof`, as isUnanswered is.
import { VISITORS_BUSY_TYPE } from "@githost/engine/contract";

export function isBusy(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { status, type } = e as Partial<Record<"status" | "type", unknown>>;
  return status === 503 && type === VISITORS_BUSY_TYPE;
}

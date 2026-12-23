// A person's codespace whose disk can't be saved (githost/githost#882): githost never stops one on a save that
// failed, so it stays up, goes on costing, and would come back older if it died. Its person is told while that
// lasts, by the engine's word through repo to their Account.

interface MachineUnsaved {
  /** When its first save in this stretch failed, ms. */
  readonly since: number;
  /** When the last good save was, ms: what it would come back as; null: it was never saved. */
  readonly savedAt: number | null;
  /** Somebody asked it to stop, and it does once it's saved. */
  readonly stopping: boolean;
  /** It would have been asleep for an hour by now: said to its person once, wherever they are. */
  readonly keptUp: boolean;
}

const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** One as the engine said it or as it was kept; undefined for anything else. */
function machineUnsavedOf(v: unknown): MachineUnsaved | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const since: unknown = Reflect.get(v, "since");
  const savedAt: unknown = Reflect.get(v, "savedAt");
  const stopping: unknown = Reflect.get(v, "stopping");
  const keptUp: unknown = Reflect.get(v, "keptUp");
  return isTime(since) &&
    (savedAt === null || isTime(savedAt)) &&
    typeof stopping === "boolean" &&
    typeof keptUp === "boolean"
    ? { since, savedAt, stopping, keptUp }
    : undefined;
}

export type { MachineUnsaved };
export { machineUnsavedOf };

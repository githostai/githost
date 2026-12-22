// A person's codespace that stopped with nobody asking (githost/program#474): its disk comes back as it was last
// saved, so what was written since is gone. Kept until its person has been told.

interface MachineCrash {
  /** When it stopped, ms. */
  readonly at: number;
  /** When its files are from, ms; null: its disk was never saved, so it starts afresh. */
  readonly savedAt: number | null;
}

const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** One as a machine said it or as it was kept; undefined for anything else. */
function machineCrashOf(v: unknown): MachineCrash | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const at: unknown = Reflect.get(v, "at");
  const savedAt: unknown = Reflect.get(v, "savedAt");
  return isTime(at) && (savedAt === null || isTime(savedAt))
    ? { at, savedAt }
    : undefined;
}

/** How long before it stopped its files are from, in words: "2 minutes". */
function lostWords(before: number): string {
  const minutes = Math.round(before / 60_000);
  if (minutes < 1) return "less than a minute";
  return minutes === 1 ? "a minute" : String(minutes) + " minutes";
}

export type { MachineCrash };
export { lostWords, machineCrashOf };

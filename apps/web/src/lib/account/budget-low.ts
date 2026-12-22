import { usdDown } from "../money.ts";
import type { Budget } from "../sessions";

/**
 * What a budget that's running low has left, and about how long that is at its pace while it works
 * (githost/program#304): "$12.00 left, about 40 minutes". Not running, it spends nothing, so no time is said.
 * Null while githost doesn't call it low, and once it's spent, which its state says.
 */
export function lowWords(b: Budget, running: boolean): string | null {
  if (b.low === null || b.exhausted) return null;
  const left = Math.max(0, b.headroom ?? 0);
  const { perHour } = b.low;
  const words = `${usdDown(left)} left`;
  if (!running || perHour <= 0) return words;
  // To five minutes, as the message to whoever may fund it says it (auth's budget-low-ops.ts).
  const minutes = Math.round((left / perHour) * 12) * 5;
  return `${words}, ${minutes < 5 ? "under 5 minutes" : `about ${minutes} minutes`}`;
}

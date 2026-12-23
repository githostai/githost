import { UNSTARTED } from "@githost/repo/ci-rerun";
import type { CheckRun } from "./api.ts";

/**
 * What a commit's failed run says where githost gave up starting its workflows, without the error at
 * its end: why, and what starts them. Undefined where they started, or are still to.
 */
export function unstartedWords(
  checks: readonly Pick<CheckRun, "workflow_run_id" | "output">[],
): string | undefined {
  for (const c of checks) {
    const said = c.workflow_run_id === null ? null : c.output.summary;
    if (
      said !== null &&
      (said.startsWith(UNSTARTED.all) || said.startsWith(UNSTARTED.rest))
    )
      return said.split("\n\n", 1)[0];
  }
  return undefined;
}

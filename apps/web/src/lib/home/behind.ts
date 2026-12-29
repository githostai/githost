// The viewer's own computers whose githost-runner is older than one nobody should stay behind (githost#1177). Home says
// so and of no other update: there are many, and a line that's always there stops being read. The computer's page and
// the list of computers have the rest.
import type * as Service from "@githost/auth/service";
import { olderThan } from "@githost/lib/runner-versions";
import type { Runner } from "../sessions.ts";

/** How lately a computer has been heard from to be spoken of: on one that's put away, no agent runs. */
const HEARD_WITHIN_MS = 7 * 86_400_000;

export interface Behind {
  /** By name, in the list's order. */
  readonly computers: readonly { readonly id: string; readonly name: string }[];
  /** Why nobody should stay behind, in the release's own words. */
  readonly why: string;
}

export function behindOf(
  runners: readonly Pick<
    Runner,
    "id" | "name" | "kind" | "online" | "lastUsedAt" | "runnerInstalledVersion"
  >[],
  newest: Service.RunnerRelease | null,
  now: number,
): Behind | null {
  const needed = newest?.needed ?? null;
  if (needed === null) return null;
  const computers = runners.filter(
    (r) =>
      r.kind === "local" &&
      (r.online ||
        (r.lastUsedAt !== null && now - r.lastUsedAt < HEARD_WITHIN_MS)) &&
      r.runnerInstalledVersion !== null &&
      // Somebody's own build is no release, so it's behind none.
      !r.runnerInstalledVersion.includes("-") &&
      olderThan(r.runnerInstalledVersion, needed.version),
  );
  return computers.length === 0
    ? null
    : {
        computers: computers.map(({ id, name }) => ({ id, name })),
        why: needed.why,
      };
}

/** Who they are in a sentence: "laptop", "laptop and studio", "laptop, studio and 3 more". */
export function behindNames({ computers }: Behind): string {
  const [a, b, ...rest] = computers.map((c) => c.name);
  if (b === undefined) return a ?? "";
  return rest.length === 0
    ? `${a ?? ""} and ${b}`
    : `${a ?? ""}, ${b} and ${String(rest.length)} more`;
}

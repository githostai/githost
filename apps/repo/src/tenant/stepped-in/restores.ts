// What `POST /audit/restores` is told (restores-ops.ts), as its client sends it.
/** What's going back, and to when: epoch ms, or null where a bookmark says it. */
interface Restore {
  readonly on: {
    readonly kind: "repository" | "account" | "agent";
    readonly id: number;
  };
  readonly to: number | null;
}

export type { Restore };

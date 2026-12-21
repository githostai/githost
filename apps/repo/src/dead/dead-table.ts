// The dead-letter queue's consumer as repo's route table states it: data only, since config reads it
// (config/config-reach.ts). What it does is dead-queue.ts.
import type { Consumer } from "@githost/lib/route-table";

const DEAD_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-dead",
    // A lost wake is told to its agent's Inbox: one call a message at most (githost#668).
    maxBatchSize: 50,
    subrequestsPerMessage: 1,
    summary:
      "Dead letters: each message another queue's consumer failed on every attempt, logged by what it was and whose, and acked. A lost wake is also told to its agent's Inbox, which asks again later.",
  },
];

export { DEAD_CONSUMERS };

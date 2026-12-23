// The dead-letter queue's consumer as repo's route table states it: data only, since config reads it
// (config/config-reach.ts). What it does is dead-queue.ts.
import type { Consumer } from "@githost/lib/route-table";

const DEAD_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-dead",
    // A lost wake is told to its agent's Inbox (githost#668), and what ends somebody's access goes back on its queue: one call a message at most.
    // A lost start is told to whoever asked: the agents' logins, once a batch, and one call.
    maxBatchSize: 25,
    subrequestsPerMessage: 2,
    summary:
      "Dead letters: each message another queue's consumer failed on every attempt, logged by what it was and whose, and acked. One that ends somebody's access goes back on its own queue. A lost wake is also told to its agent's Inbox, which asks again later. Whoever asked for a lost start is told, or the hook's run that did.",
  },
];

export { DEAD_CONSUMERS };

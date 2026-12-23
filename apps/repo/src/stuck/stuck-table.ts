// githost-stuck's consumer as repo's route table states it: data only, since config reads it
// (config/config-reach.ts). What it does is stuck-queue.ts.
import type { Consumer } from "@githost/lib/route-table";

const STUCK_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-stuck",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "What an agent's container or a codespace has stuck, from the engine, which has no database: written to the directory, in place of what that object said before.",
  },
];

export { STUCK_CONSUMERS };

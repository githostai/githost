// The templates aspect's queued work (templates-ops.ts): `templates/copy`, the template's files
// brought into a repository just made from it.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as TemplatesOps from "./templates-ops.ts";
import { MAX_NAMED } from "../lfs/lfs-routes.ts";
import { MAX_BRANCHES } from "./templates.ts";

type TemplatesMessage = TemplatesOps.CopyMessage;

/** Its one kind of message. */
async function receiveTemplatesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: TemplatesMessage,
): Promise<void> {
  await TemplatesOps.copyStep(access.context, message);
}

const templatesPolicies: Queue.Policies<TemplatesMessage> = {
  "templates/copy": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A repository started from a template: lost, it says its files are on their way for good. Queued so the create answers at once, however large the template. Its maker's right to write here, ≤2; the template's loan, 1; the payer's reserve, 1; the engine's copy, 1; the reserve of what it made, 1; its hooks read and registered, ≤2. A failure schedules its own retry.",
    cost: 8,
    // Its items are the branches: a ref, its log and facts, and its commit's writer. Measured 93 R
    // and 48 W with one, 578 R and 490 W with 41 (tests/system/rows-world.ts).
    rows: {
      read: 110,
      written: 60,
      // Or a file in Git LFS its commits name.
      each: { read: 14, written: 12, most: MAX_BRANCHES + MAX_NAMED },
    },
  },
};

export type { TemplatesMessage as Message };
export { templatesPolicies as policies, receiveTemplatesMessage as receive };

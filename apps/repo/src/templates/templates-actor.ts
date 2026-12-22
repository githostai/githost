// The templates aspect's queued work (templates-ops.ts): `templates/copy`, the template's files
// brought into a repository just made from it.
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as TemplatesOps from "./templates-ops.ts";
import { MAX_BRANCHES } from "./templates.ts";

type TemplatesMessage = TemplatesOps.CopyMessage;

async function receiveTemplatesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: TemplatesMessage,
): Promise<void> {
  const { type } = message;
  switch (type) {
    case "templates/copy":
      return TemplatesOps.copyStep(access.context, message);
    default:
      return Queue.unknownMessage(type, message.type);
  }
}

const templatesPolicies: Queue.Policies<TemplatesMessage> = {
  "templates/copy": {
    kind: "must-not-be-lost",
    why: "A repository started from a template: lost, it says its files are on their way for good. Queued so the create answers at once, however large the template. Its maker's right to write here, ≤2; the template's loan, 1; the payer's reserve, 1; the engine's copy, 1; its hooks read and registered, ≤2. A failure schedules its own retry.",
    cost: 7,
    // Its items are the branches: a ref, its log and facts, and its commit's writer.
    rows: {
      read: 150,
      written: 70,
      each: { read: 25, written: 14, most: MAX_BRANCHES },
    },
  },
};

export type { TemplatesMessage as Message };
export { templatesPolicies as policies, receiveTemplatesMessage as receive };

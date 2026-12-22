// objects/expire: forget made objects nothing came to point at, a page at a time, and schedule the
// next pass for the oldest left. Only this aspect's SQL and reclaim's mark, in one transaction.
import type * as Queue from "@githost/lib/queue";
import { countItems } from "@githost/lib/row-meter-part";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as ObjectsSql from "./objects-sql.ts";

interface ObjectsExpireMessage {
  readonly type: "objects/expire";
}

type ObjectsMessage = ObjectsExpireMessage;

/** objects/expire, the aspect's one message: no switch until there's a second. */
function receiveObjectsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: ObjectsMessage,
): Promise<void> {
  const { sql, storage } = access.context;
  const now = Date.now();
  storage.transactionSync(() => {
    const expired = ObjectsSql.expire(sql, now);
    // Its rows' items: the made objects it forgot, a page at most.
    countItems(expired);
    if (expired > 0) ReclaimOps.noteReclaim(sql, now);
  });
  return Promise.resolve();
}

const objectsPolicies: Queue.Policies<ObjectsMessage> = {
  "objects/expire": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "It is the only pass that forgets made objects: lost, the made_expiry mark stays set, nothing arms another, and each one made from then on is kept, and counts against the repository's limit, forever.",
    cost: 0,
    // Its items are the made objects it forgets (5 read, 2 written each, with the roots log's), a
    // page at most: 17 read and 11 written for 3, 1,502 and 605 for 300 (storage-rows.test.ts).
    rows: {
      read: 20,
      written: 15,
      each: { read: 6, written: 3, most: ObjectsSql.EXPIRE_PAGE },
    },
  },
};

export type { ObjectsMessage as Message };
export { receiveObjectsMessage as receive, objectsPolicies as policies };

// The merge queue's path (src/merge-queue/merge-queue-path.ts) for tests that want nothing to merge:
// every build fails, and every landing is refused.
import type * as MergeQueuePath from "../../src/merge-queue/merge-queue-path.ts";

const REFUSED = "this test merges nothing";

export const refusingPath: MergeQueuePath.Path = {
  group: () => Promise.resolve({ ok: false, failed: REFUSED }),
  prepareLand: () =>
    Promise.resolve({ ok: false, refused: "merge", reason: REFUSED }),
  applyLand: () => {
    throw new Error(REFUSED);
  },
  forgetLand: () => undefined,
  writeRefs: (_access, writes) => {
    if (writes.length > 0) throw new Error(REFUSED);
  },
};

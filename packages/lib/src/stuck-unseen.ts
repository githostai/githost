// The kinds of step that must not be lost and can't say yet when they're stuck (githost/githost#854), for the
// administrators' page of what's stuck to name. A step says it by throwing, or with `failing` on the try it
// queues itself (queue.ts EnqueueParams). These do their work in a job that ends after the step has, so nothing
// of the queue's knows it failed. The list only shrinks (apps/repo/test/stuck-unseen.test.ts).
import type { IfStuck } from "./queue.ts";

/** A kind of step, and what it may mean to people that it's stuck: its policy's own word. */
export interface Unseen {
  readonly step: string;
  readonly means: IfStuck;
}

export const UNSEEN: readonly Unseen[] = [
  // A rewrite or a scan the engine took and then failed: a new one starts ten minutes on, each time from nothing.
  { step: "packs/reclaim", means: "stored" },
];

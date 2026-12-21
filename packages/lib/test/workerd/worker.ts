// The Worker lib's workerd tests run beside: one Durable Object with SQLite storage, so a test
// reaches a real SqlStorage (runInDurableObject), which does nothing itself, and one of src/quiet.ts's,
// with its other entrypoints.
import { DurableObject } from "cloudflare:workers";
import { QuietDoor, QuietObject, QuietService } from "../../src/quiet.ts";

export class LibTestObject extends DurableObject {
  /** An RPC method of its own, for what calls one through a wrapper (subrequest-budget). */
  next(n: number): number {
    return n + 1;
  }
}
export class QuietTestObject extends QuietObject {}
export { QuietDoor };
export class QuietTestService extends QuietService {
  protected override readonly stops = ["QuietTestObject"];
}

export default {
  fetch(): Response {
    return new Response("lib's test Worker", { status: 404 });
  },
};

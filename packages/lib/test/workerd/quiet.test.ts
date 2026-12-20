// src/quiet.ts in workerd: what a quieted instance answers, and that its objects keep their tables and their
// alarms. A container can't run here, so what stops one is tested on a stand-in.
import {
  env,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { STOP_HEADER } from "../../src/quiet-names.ts";
import { AGAIN_MS, stopContainer } from "../../src/quiet.ts";
import type * as Main from "./worker.ts";
import type { QuietTestObject } from "./worker.ts";

declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    /** What types `exports`: this suite's Worker. */
    interface GlobalProps {
      mainModule: typeof Main;
    }
    interface Env {
      /** vitest.config.ts's quiet Durable Object. */
      QUIET_TEST_OBJECT: DurableObjectNamespace<QuietTestObject>;
    }
  }
}

const refused = (r: Response) => {
  expect(r.status).toBe(503);
  expect(r.headers.get("retry-after")).toBe("60");
  expect(r.headers.get("cache-control")).toBe("no-store");
};

describe("a quiet instance", () => {
  it("tells every request to come back later", async () => {
    refused(await exports.QuietTestService.fetch("https://x/alice/repo"));
    refused(await exports.QuietDoor.fetch("https://x/put"));
    refused(await env.QUIET_TEST_OBJECT.getByName("a").fetch("https://x/"));
  });

  it("sets an alarm that comes due again, and changes no table", async () => {
    const stub = env.QUIET_TEST_OBJECT.getByName("alarm");
    await runInDurableObject(stub, async (_o, state) => {
      state.storage.sql.exec("CREATE TABLE t (n INTEGER)");
      state.storage.sql.exec("INSERT INTO t VALUES (7)");
      await state.storage.setAlarm(Date.now() + 1000);
    });
    const before = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_o, state) => {
      const at = await state.storage.getAlarm();
      expect(at).toBeGreaterThanOrEqual(before + AGAIN_MS);
      expect(state.storage.sql.exec("SELECT n FROM t").toArray()).toEqual([
        { n: 7 },
      ]);
    });
  });

  it("leaves an alarm that isn't due where it is", async () => {
    const stub = env.QUIET_TEST_OBJECT.getByName("later");
    const at = Date.now() + 5 * AGAIN_MS;
    await runInDurableObject(stub, (_o, state) => state.storage.setAlarm(at));
    await stub.fetch("https://x/");
    await runInDurableObject(stub, async (_o, state) => {
      expect(await state.storage.getAlarm()).toBe(at);
    });
  });

  it("wakes the object a stop names, and answers the same whatever it names", async () => {
    const id = env.QUIET_TEST_OBJECT.idFromName("stop").toString();
    await exports.QuietTestService.fetch("https://x/", {
      headers: { [STOP_HEADER]: `QuietTestObject/${id}` },
    });
    expect(
      (await listDurableObjectIds(env.QUIET_TEST_OBJECT)).map(String),
    ).toContain(id);
    for (const named of [
      `QuietTestObject/${id}`,
      `QuietTestObject/${id.slice(1)}`,
      `QuietDoor/${id}`,
      `Nothing/${id}`,
      `constructor/${id}`,
      "",
    ])
      refused(
        await exports.QuietTestService.fetch("https://x/", {
          headers: { [STOP_HEADER]: named },
        }),
      );
  });
});

describe("stopContainer", () => {
  it("stops one that runs, and only that", async () => {
    let stopped = 0;
    const destroy = (): Promise<void> => {
      stopped += 1;
      return Promise.resolve();
    };
    await stopContainer(undefined);
    await stopContainer({ running: false, destroy });
    expect(stopped).toBe(0);
    await stopContainer({ running: true, destroy });
    expect(stopped).toBe(1);
  });

  it("doesn't throw when it can't: an alarm would be retried, then lost", async () => {
    await stopContainer({
      running: true,
      destroy: () => Promise.reject(new Error("no")),
    });
  });
});

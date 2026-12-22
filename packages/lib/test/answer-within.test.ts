// A read of a silent object is given up on; a write, a channel and what isn't an object's aren't (githost#787).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answeringAt, answeringWithin } from "../src/answer-within.ts";

/** Objects of which `silent` never answers, and what each was asked. */
function world() {
  const asked: string[] = [];
  const stub = (who: string) => ({
    fetch: (
      input: string,
      init?: { method?: string; headers?: object },
    ): Promise<string> => {
      asked.push(`${who} ${init?.method ?? "GET"} ${input}`);
      return who.endsWith("silent")
        ? new Promise<string>(() => undefined)
        : Promise.resolve("ok");
    },
  });
  const env = {
    KEY: "k",
    RepoDomain: { getByName: (n: string) => stub("repo " + n) },
    LimitDomain: { getByName: (n: string) => stub("limit " + n) },
    RepoService: stub("service silent"),
  };
  return { asked, env: answeringWithin(env, 20, 40) };
}

/** Whether `p` is still waiting after `ms`. */
const waits = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  await Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(true), ms)),
  ]);

void describe("answeringWithin", () => {
  void it("gives up on a read, and doesn't ask that object again for the same request", async () => {
    const { env, asked } = world();
    const silent = env.RepoDomain.getByName("silent");
    await assert.rejects(silent.fetch("/a"), /no answer within 20 ms/);
    await assert.rejects(
      env.RepoDomain.getByName("silent").fetch("/b", { method: "GET" }),
      /before/,
    );
    assert.equal(await env.RepoDomain.getByName("other").fetch("/c"), "ok");
    assert.deepEqual(asked, ["repo silent GET /a", "repo other GET /c"]);
    await assert.rejects(env.RepoService.fetch("/code/1"), /within 40 ms/);
    assert.equal(env.KEY, "k");
  });

  void it("waits for a write, a channel and an object with its own ways to wait", async () => {
    const { env } = world();
    const silent = env.RepoDomain.getByName("silent");
    const channel = { headers: { Upgrade: "websocket" } };
    const [write, open, limit] = await Promise.all([
      waits(silent.fetch("/w", { method: "POST" }), 60),
      waits(silent.fetch("/channel", channel), 60),
      waits(env.LimitDomain.getByName("silent").fetch("/l"), 60),
    ]);
    assert.deepEqual([write, open, limit], [true, true, true]);
  });

  void it("gives up on the one path of a service it's told only reads, whatever its method", async () => {
    const asked: string[] = [];
    const service = {
      fetch: (input: string, _init?: object): Promise<string> => {
        asked.push(input);
        return new Promise<string>(() => undefined);
      },
    };
    const patient = answeringAt(service, "/git/refs", 20);
    const post = { method: "POST" };
    await assert.rejects(
      patient.fetch("https://repo.local/git/refs", post),
      /no answer within 20 ms/,
    );
    assert.equal(
      await waits(patient.fetch("https://repo.local/git/receive", post), 60),
      true,
    );
    assert.equal(asked.length, 2);
  });
});

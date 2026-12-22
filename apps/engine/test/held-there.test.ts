// The held-back secrets of agents in a person's codespace (held-there.ts): a door always has every stand-in for its
// host, whoever was launched last, and each session's stand-in is its own.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { x25519Ring } from "../../../config/keys.ts";
import * as AgentKeys from "../src/agent-keys.ts";
import * as HeldThere from "../src/held-there.ts";

const OPENS = JSON.stringify(x25519Ring("k1").ring);
const CALLER = {
  kind: "codespace",
  of: { runnerId: "runner-c", ownerId: 101, codespace: "harbor-x7" },
} as const;
const secret = (name: string, ...hosts: string[]): AgentKeys.HeldKey => ({
  key: "a101:" + name,
  name,
  shape: { prefix: "", length: 40, alphabet: "base62" },
  hosts,
});
const keysOf = (
  held: readonly AgentKeys.HeldKey[],
): Promise<AgentKeys.AgentKeys> =>
  AgentKeys.keysFor(OPENS, CALLER, held, new Set());

async function launch(
  there: HeldThere.HeldThere,
  session: string,
  ...held: AgentKeys.HeldKey[]
): Promise<{ there: HeldThere.HeldThere; env: AgentKeys.AgentKeys["env"] }> {
  const keys = await keysOf(HeldThere.fitting(there, session, held));
  return { there: HeldThere.launched(there, session, keys), env: keys.env };
}

const idsAt = (there: HeldThere.HeldThere, host: string): string[] =>
  HeldThere.standInsFor(there, host).map((s) => s.key);

void describe("held-there", () => {
  void it("keeps the person's stand-in and every session's on one host's door, each its own", async () => {
    const mine = await keysOf([secret("API", "api.example.com")]);
    const start = HeldThere.atStart(mine);
    const one = await launch(start, "s-1", secret("API", "api.example.com"));
    const two = await launch(
      one.there,
      "s-2",
      secret("API", "api.example.com"),
      secret("OTHER", "other.example.com"),
    );
    assert.deepEqual(idsAt(two.there, "api.example.com"), [
      "a101:API",
      "a101:API@s-1",
      "a101:API@s-2",
    ]);
    assert.deepEqual(idsAt(two.there, "other.example.com"), ["a101:OTHER@s-2"]);
    assert.equal(
      new Set([mine.env["API"], one.env["API"], two.env["API"]]).size,
      3,
    );

    // Launched again without it, one session's goes and the other's stays; launched with it, it's the same again.
    const without = await launch(two.there, "s-1");
    assert.deepEqual(idsAt(without.there, "api.example.com"), [
      "a101:API",
      "a101:API@s-2",
    ]);
    const again = await launch(
      without.there,
      "s-1",
      secret("API", "api.example.com"),
    );
    assert.equal(again.env["API"], one.env["API"]);
  });

  void it("leaves out a secret whose hosts don't fit, whole, and still takes one whose do", async () => {
    let there = HeldThere.atStart(AgentKeys.NONE);
    for (let i = 0; i < HeldThere.MAX_HOSTS - 1; i++)
      ({ there } = await launch(
        there,
        "s-" + String(i % 3),
        secret("A", `h${String(i)}.example.com`),
      ));
    const last = await launch(
      there,
      "s-9",
      secret("TWO", "new-1.example.com", "new-2.example.com"),
      secret("OLD", "h0.example.com"),
      secret("ONE", "new-3.example.com"),
    );
    assert.equal(last.env["TWO"], undefined);
    assert.notEqual(last.env["OLD"], undefined);
    assert.notEqual(last.env["ONE"], undefined);
    assert.equal(last.there.opened.length, HeldThere.MAX_HOSTS);
  });

  void it("keeps the sessions launched last", async () => {
    let there = HeldThere.atStart(AgentKeys.NONE);
    for (let i = 0; i <= HeldThere.MAX_SESSIONS; i++)
      ({ there } = await launch(
        there,
        "s-" + String(i),
        secret("API", "api.example.com"),
      ));
    const ids = idsAt(there, "api.example.com");
    assert.equal(ids.length, HeldThere.MAX_SESSIONS);
    assert.equal(ids[0], "a101:API@s-1");
  });

  void it("gives an agent's own machine what its launch brings, in place of what it had, and keeps count of its hosts", async () => {
    const kept = secret("KEPT", "api.example.com");
    const gone = secret("GONE", "api.example.com", "gone.example.com");
    const first = await keysOf([kept, gone]);
    const start = HeldThere.atStart(
      first,
      HeldThere.settledOf(5, ["PLAIN"], [kept, gone], first),
    );
    const later = secret("LATER", "later.example.com");
    const held = HeldThere.fitting(start, null, [kept, later]);
    const keys = await keysOf(held);
    const there = HeldThere.again(
      start,
      keys,
      HeldThere.settledOf(5, [], held, keys),
    );
    assert.deepEqual(idsAt(there, "api.example.com"), ["a101:KEPT"]);
    assert.deepEqual(idsAt(there, "gone.example.com"), []);
    assert.deepEqual(idsAt(there, "later.example.com"), ["a101:LATER"]);
    assert.equal(keys.env["KEPT"], first.env["KEPT"]);
    // A name taken away is free again, and a host once opened still counts.
    assert.deepEqual(HeldThere.settledFor(there, null)?.names, {
      KEPT: "a101:KEPT",
      LATER: "a101:LATER",
    });
    assert.deepEqual([...there.opened].sort(), [
      "api.example.com",
      "gone.example.com",
      "later.example.com",
    ]);
  });

  void it("puts a key given later beside what's there, and keeps the stand-in it replaces until the machine stops", async () => {
    const key = (id: string): AgentKeys.HeldKey => ({
      ...secret("SHIP_KEY", "api.example.com"),
      key: id,
      repoId: 12,
    });
    const had = key("a5.1");
    const first = await keysOf([had]);
    const settled = HeldThere.settledOf(12, ["PLAIN"], [had], first);
    assert.deepEqual(settled, {
      repoId: 12,
      names: { PLAIN: "", SHIP_KEY: "a5.1" },
    });
    const later = key("a5.2");
    // An agent's own machine: its stand-ins are its own, by the keys' plain ids.
    const own = HeldThere.atStart(first, settled);
    const mine = HeldThere.given(
      own,
      null,
      later,
      await keysOf(HeldThere.fitting(own, null, [later])),
    );
    assert.deepEqual(idsAt(mine, "api.example.com"), ["a5.1", "a5.2"]);
    assert.deepEqual(HeldThere.settledFor(mine, null)?.names, {
      PLAIN: "",
      SHIP_KEY: "a5.2",
    });

    // Given again, since the answer that time may have been lost: there once.
    const again = HeldThere.given(
      mine,
      null,
      later,
      await keysOf(HeldThere.fitting(mine, null, [later])),
    );
    assert.deepEqual(again, mine);

    // In a codespace, one session's: the other's stay as they were, and nothing is settled for one launched before
    // this was kept.
    const there = HeldThere.launched(
      HeldThere.launched(HeldThere.atStart(AgentKeys.NONE), "s-1", first),
      "s-2",
      AgentKeys.NONE,
      { repoId: null, names: {} },
    );
    const theirs = HeldThere.given(
      there,
      "s-2",
      later,
      await keysOf(HeldThere.fitting(there, "s-2", [later])),
    );
    assert.deepEqual(idsAt(theirs, "api.example.com"), ["a5.1", "a5.2@s-2"]);
    assert.deepEqual(HeldThere.settledFor(theirs, "s-2")?.names, {
      SHIP_KEY: "a5.2",
    });
    assert.equal(HeldThere.settledFor(theirs, "s-1"), undefined);
  });
});

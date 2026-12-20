import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { remoteControlLinkOf } from "../src/remote-control.ts";

void describe("a Remote Control link's state", () => {
  void it("reads a live one, and one that isn't with its cause", () => {
    assert.deepEqual(
      remoteControlLinkOf({ live: true, since: 5, cause: "x" }),
      {
        live: true,
        since: 5,
      },
    );
    const down = { live: false, since: 5, cause: "signed-out" } as const;
    assert.deepEqual(remoteControlLinkOf({ ...down, extra: 1 }), down);
  });

  void it("reads a cause it doesn't know, or none, as other", () => {
    for (const cause of ["brand-new", 3, undefined])
      assert.deepEqual(remoteControlLinkOf({ live: false, since: 5, cause }), {
        live: false,
        since: 5,
        cause: "other",
      });
  });

  void it("drops what isn't one", () => {
    for (const bad of [
      null,
      "live",
      {},
      { live: true },
      { live: "yes", since: 5 },
      { live: true, since: 0 },
      { live: true, since: 1.5 },
      { live: true, since: Number.MAX_SAFE_INTEGER },
    ])
      assert.equal(remoteControlLinkOf(bad), undefined);
  });
});

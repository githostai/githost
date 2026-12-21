// The shed: an address's bucket for what hasn't verified, a credential's own where it has one, and
// a key whose limiter fails refused, that key alone.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { addressKey } from "../src/client-ip.ts";
import {
  chargeAddress,
  chargeCredential,
  chargeGit,
  chargeVerify,
  type Limiter,
} from "../src/shed.ts";

function limiter(success: boolean | "throws"): Limiter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    limit(o) {
      keys.push(o.key);
      if (success === "throws") return Promise.reject(new Error("down"));
      return Promise.resolve({ success });
    },
  };
}

void describe("the shed", () => {
  void it("charges an address by lib's key, and a credential by its seal key", async () => {
    const l = limiter(true);
    strictEqual(await chargeAddress(l, "203.0.113.9"), true);
    strictEqual(await chargeCredential(l, "abc"), true);
    deepStrictEqual(l.keys, [addressKey("203.0.113.9"), "cred:abc"]);
  });

  void it("charges a credential check to the address's own verify key, apart from its probes", async () => {
    const l = limiter(true);
    strictEqual(await chargeVerify(l, "203.0.113.9"), true);
    deepStrictEqual(l.keys, ["verify:" + addressKey("203.0.113.9")]);
  });

  void it("answers the limiter's refusal", async () => {
    strictEqual(await chargeCredential(limiter(false), "abc"), false);
    strictEqual(await chargeAddress(limiter(false), null), false);
  });

  void it("refuses the key whose limiter fails", async () => {
    strictEqual(await chargeCredential(limiter("throws"), "abc"), false);
    strictEqual(await chargeAddress(limiter("throws"), "203.0.113.9"), false);
  });

  void it("refuses everything when the deploy left the binding out", async () => {
    strictEqual(await chargeAddress(undefined, "203.0.113.7"), false);
    strictEqual(await chargeVerify(undefined, null), false);
    strictEqual(await chargeGit(undefined, null), false);
    strictEqual(await chargeCredential(undefined, "abc"), false);
  });
});

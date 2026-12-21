// The domain apps are served under is never one githost's own pages share (src/app-address.ts, program#474).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appsApart } from "../src/app-address.ts";

void describe("the domain apps are served under", () => {
  void it("is the one set, where it's a site of its own", () => {
    for (const [apps, githost] of [
      ["apps.example", "https://githost.ai"],
      ["ports.apps.example", "https://githost.ai"],
      ["apps.dev", "https://git.example.com"],
      ["localhost:7800", "http://localhost:7800"],
      ["localhost:7800", "http://127.0.0.1:7800"],
    ] as const)
      assert.equal(appsApart(apps, githost), apps);
  });

  void it("is none, where a page there could set githost's cookies", () => {
    for (const [apps, githost] of [
      ["", "https://githost.ai"],
      ["githost.ai", "https://githost.ai"],
      ["GITHOST.ai", "https://githost.ai"],
      ["githost.ai.", "https://githost.ai"],
      ["githost.ai:8443", "https://githost.ai"],
      ["apps.githost.ai", "https://githost.ai"],
      ["example.com", "https://git.example.com"],
      ["apps.example.com", "https://git.example.com"],
      ["ai", "https://githost.ai"],
    ] as const)
      assert.equal(appsApart(apps, githost), "", apps + " for " + githost);
  });
});

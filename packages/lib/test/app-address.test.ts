// The domain apps are served under is never one githost's own pages share (src/app-address.ts, program#474).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appsApart,
  formatAppLabel,
  parseAppHost,
  parseAppLabel,
} from "../src/app-address.ts";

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

void describe("an address's first label", () => {
  void it("names an agent's machine, or a person's own codespace, and reads back as it was written", () => {
    for (const at of [
      { agentId: 1073745001, port: 5173 },
      { agentId: 1, port: 1 },
      { codespace: "my-app-0123456789abcdef", port: 3000 },
      { codespace: "codespace-zzzzzzzzzzzzzzzz", port: 65535 },
      { codespace: "a".repeat(40) + "-" + "b".repeat(16), port: 65535 },
    ] as const) {
      const label = formatAppLabel(at);
      assert.ok(label.length <= 63, label);
      assert.deepEqual(parseAppLabel(label), at);
    }
  });

  void it("never takes one for the other", () => {
    assert.deepEqual(parseAppLabel("m1-5173"), { agentId: 1, port: 5173 });
    assert.deepEqual(parseAppLabel("mabc-0123456789abcdef-80"), {
      codespace: "mabc-0123456789abcdef",
      port: 80,
    });
  });

  void it("is no address for anything else", () => {
    for (const label of [
      "m0-5173",
      "m1-0",
      "m1-65536",
      "web-0123456789abcde-80",
      "0123456789abcdef-80",
      "my-app-0123456789abcdef",
      "my-app-0123456789ABCDEF-80",
      "a".repeat(41) + "-" + "b".repeat(16) + "-80",
      "my_app-0123456789abcdef-80",
    ])
      assert.equal(parseAppLabel(label), undefined, label);
  });

  void it("is read from a host under the apps domain alone", () => {
    assert.deepEqual(
      parseAppHost("My-App-0123456789abcdef-3000.apps.example", "apps.example"),
      { codespace: "my-app-0123456789abcdef", port: 3000 },
    );
    assert.equal(
      parseAppHost(
        "my-app-0123456789abcdef-3000.other.example",
        "apps.example",
      ),
      undefined,
    );
  });
});

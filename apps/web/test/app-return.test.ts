import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostOf, onThisComputer } from "../src/lib/app-return.ts";

void describe("where a connected app goes back to", () => {
  void it("knows this computer's own addresses, and no name that only starts like one", () => {
    for (const url of [
      "http://localhost:61695/callback",
      "http://127.0.0.1:8080/cb",
      "http://[::1]:9/cb",
    ])
      assert.equal(onThisComputer(url), true, url);
    for (const url of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://localhost.example/cb",
      "https://127.0.0.1.example/cb",
      "nonsense",
    ])
      assert.equal(onThisComputer(url), false, url);
  });

  void it("names a host, and says what isn't a URL as it is", () => {
    assert.equal(hostOf("https://claude.ai/oauth/x"), "claude.ai");
    assert.equal(hostOf("nonsense"), "nonsense");
  });
});

// The purpose of the claim that stops one codespace (src/codespace-stop.ts): it reads back as it was
// written, fits a service claim's 64 characters, and no other purpose reads as one.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codespaceStopOf,
  codespaceStopPurpose,
} from "../src/codespace-stop.ts";

const ID = "0f3a5c1e-7b2d-4e8f-9a6b-1c2d3e4f5a6b";

void test("reads back the organization and the codespace, within a purpose's length", () => {
  for (const orgId of [1, 1_073_744_912, 2 ** 40 - 1]) {
    const purpose = codespaceStopPurpose({ orgId, codespaceId: ID });
    assert.deepEqual(codespaceStopOf(purpose), { orgId, codespaceId: ID });
    assert.match(purpose, /^[a-z][a-z0-9/._-]{0,63}$/);
  }
});

void test("is no other purpose", () => {
  for (const purpose of [
    "codespace-stop",
    "codespace-stop/a",
    "codespace-stop/0/" + ID,
    "codespace-stop/a/" + ID + "/b",
    "codespace-stop/a/../b",
    "codespace-use",
    "x/codespace-stop/a/" + ID,
  ])
    assert.equal(codespaceStopOf(purpose), undefined, purpose);
});

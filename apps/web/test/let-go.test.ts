// Which words a tab let go (lib/let-go.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as LetGo from "../src/lib/let-go.ts";

function store() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}
const AT = "/agents/ines/builder-7";

void test("the words that were sent are known again, whatever their line breaks, and no others are", () => {
  const s = store();
  LetGo.letGo(s, AT, "ada", "One\r\ntwo\n");
  assert.equal(LetGo.wasLetGo(s, AT, "ada", "One\ntwo"), true);
  assert.equal(LetGo.wasLetGo(s, AT, "ada", "One\ntwo, and more"), false);
  assert.equal(
    LetGo.wasLetGo(s, "/agents/ines/lead", "ada", "One\ntwo"),
    false,
  );
  assert.equal(LetGo.wasLetGo(s, AT, "rex", "One\ntwo"), false);
  LetGo.clear(s);
  assert.equal(LetGo.wasLetGo(s, AT, "ada", "One\ntwo"), false);
});

void test("several sends back are known, an empty box is none, and the words themselves aren't kept", () => {
  const s = store();
  LetGo.letGo(s, AT, "ada", "Leave the index");
  LetGo.letGo(s, AT, "ada", "Then the import");
  LetGo.letGo(s, AT, "ada", " ");
  assert.equal(LetGo.wasLetGo(s, AT, "ada", "Leave the index"), true);
  assert.equal(LetGo.wasLetGo(s, AT, "ada", "Then the import"), true);
  assert.equal(LetGo.wasLetGo(s, AT, "ada", ""), false);
  assert.doesNotMatch(s.getItem("githost:let-go") ?? "", /index|import/);
});

void test("a tab whose storage is full goes on", () => {
  const full = {
    ...store(),
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  assert.doesNotThrow(() => LetGo.letGo(full, AT, "ada", "Leave the index"));
});

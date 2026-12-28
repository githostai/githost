// What's typed to an agent and not sent (lib/write-draft.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Write from "../src/lib/write-draft.ts";

function store() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}
const draft = (login: string): Write.WriteDraft => ({
  login,
  text: "Leave the index until the import is in.",
  title: "",
  tab: "message",
});
const AT = "row:ines/builder-7";

void test("words to an agent are their writer's: nobody else is given them, and their page removes them", () => {
  const s = store();
  Write.keep(s, AT, draft("ada"));
  assert.deepEqual(Write.kept(s, AT, "ada"), draft("ada"));
  assert.equal(Write.kept(s, AT, "rex"), undefined);
  Write.sweep(s, "ada");
  assert.equal(Write.holds(s), true);
  Write.sweep(s, "rex");
  assert.equal(Write.holds(s), false);
});

void test("words offered for a box never take the place of what its writer typed, and offered twice they're both there", () => {
  const s = store();
  const said = (login: string) => Write.kept(s, AT, login)?.text;
  Write.offer(s, AT, "ada", "I put a.txt in your folder.");
  Write.offer(s, AT, "ada", "I put a.txt in your folder.");
  assert.equal(said("ada"), "I put a.txt in your folder.");
  Write.offer(s, AT, "ada", "I put b.txt in your folder.");
  assert.equal(
    said("ada"),
    "I put a.txt in your folder.\nI put b.txt in your folder.",
  );
  Write.keep(s, AT, draft("ada"));
  Write.offer(s, AT, "ada", "I put c.txt in your folder.");
  assert.deepEqual(Write.kept(s, AT, "ada"), draft("ada"));
  // What somebody else left there isn't theirs.
  Write.offer(s, AT, "rex", "I put d.txt in your folder.");
  assert.equal(said("rex"), "I put d.txt in your folder.");
});

void test("words that don't say whose they are go, and nothing else in the tab does", () => {
  const s = store();
  s.setItem(`githost:write:${AT}`, JSON.stringify({ text: "Whose?" }));
  s.setItem("githost:write:/agents/ines/builder-7", "not JSON");
  s.setItem("theme", "dark");
  assert.equal(Write.kept(s, AT, "ada"), undefined);
  Write.sweep(s, "ada");
  assert.equal(Write.holds(s), false);
  Write.keep(s, AT, draft("ada"));
  Write.clear(s);
  assert.equal(Write.holds(s), false);
  assert.equal(s.getItem("theme"), "dark");
});

void test("words sent and never answered keep their id, until a page gives them another", () => {
  const s = store();
  const page = "/agents/ines/builder-7";
  Write.keep(s, page, { ...draft("ada"), text: "One\ntwo", id: "a" });
  Write.keep(s, AT, { ...draft("ada"), id: "b" });
  assert.equal(Write.holdsAll(s, page, ["One\r\ntwo"]), true);
  assert.equal(Write.holdsAll(s, page, ["One\r\ntwo", "More"]), false);
  assert.equal(Write.holdsAll(s, page, []), false);
  Write.renew(s, "rex", ["One\ntwo"], "c");
  Write.renew(s, "ada", ["One\r\ntwo"], "d");
  assert.equal(Write.kept(s, page, "ada")?.id, "d");
  assert.equal(Write.kept(s, AT, "ada")?.id, "b");
});

// A comment box's unsent text (lib/box-draft.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Box from "../src/lib/box-draft.ts";
import * as LetGo from "../src/lib/let-go.ts";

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
const draft = (login: string, sent = false): Box.BoxDraft => ({
  login,
  text: "Is this row worth its own query?",
  from: "",
  choice: "REQUEST_CHANGES",
  sent,
});
const AT = Box.boxAt("/harbor/host/pull/12", "review");

void test("a pull request's two tabs share a box, and nothing else's does", () => {
  assert.equal(Box.boxAt("/harbor/host/pull/12/files", "review"), AT);
  assert.notEqual(Box.boxAt("/harbor/host/pull/13/files", "review"), AT);
  assert.notEqual(Box.boxAt("/harbor/host/pull/12", "comment"), AT);
});

void test("a page's boxes hold what was sent only when every text of it is there, whatever its line breaks", () => {
  const s = store();
  const at = (name: string) => Box.boxAt("/harbor/host/issues/new", name);
  Box.keep(s, at("title"), { ...draft("ada"), text: "Slow list" });
  Box.keep(s, at("body"), { ...draft("ada"), text: "One\nTwo" });
  const has = (path: string, ...texts: string[]) =>
    Box.holdsAll(s, path, texts);
  assert.equal(has("/harbor/host/issues/new", "Slow list", "One\r\nTwo"), true);
  assert.equal(has("/harbor/host/issues/new", "Slow list", "Three"), false);
  assert.equal(has("/harbor/host/issues", "Slow list"), false);
  assert.equal(has("/harbor/host/issues/new"), false);
});

void test("what's typed is its writer's: nobody else is given it, and their page removes it", () => {
  const s = store();
  Box.keep(s, AT, draft("ada"));
  assert.deepEqual(Box.kept(s, AT, "ada"), draft("ada"));
  assert.equal(Box.kept(s, AT, "rex"), undefined);
  Box.sweep(s, "ada", false);
  assert.equal(s.length, 1);
  Box.sweep(s, "rex", false);
  assert.equal(s.length, 0);
});

void test("what was sent goes once a page says it was done, and what wasn't sent stays", () => {
  const s = store();
  Box.keep(s, AT, draft("ada", true));
  Box.keep(s, AT + "2", draft("ada"));
  Box.sweep(s, "ada", true);
  assert.equal(Box.kept(s, AT, "ada"), undefined);
  assert.deepEqual(Box.kept(s, AT + "2", "ada"), draft("ada"));
  // Back empties a box of what was sent, and of nothing else.
  const { text } = draft("ada");
  assert.equal(LetGo.wasLetGo(s, AT, "ada", text), true);
  assert.equal(LetGo.wasLetGo(s, AT + "2", "ada", text), false);
});

void test("sent, then a page that doesn't say it was done: kept, and a later act's done leaves it", () => {
  const s = store();
  Box.keep(s, AT, draft("ada", true));
  Box.sweep(s, "ada", false);
  assert.deepEqual(Box.kept(s, AT, "ada"), draft("ada"));
  Box.sweep(s, "ada", true);
  assert.deepEqual(Box.kept(s, AT, "ada"), draft("ada"));
});

void test("signing out removes every one and nothing else in the tab; one that isn't whole isn't given", () => {
  const s = store();
  s.setItem("githost:theme", "dark");
  Box.keep(s, AT, draft("ada"));
  s.setItem("githost:box:/x#comment", '{"login":"ada"}');
  assert.equal(Box.kept(s, "/x#comment", "ada"), undefined);
  Box.clear(s);
  assert.equal(s.length, 1);
});

void test("what was just sent takes a new id when the page says its own can't post anymore", () => {
  const s = store();
  Box.keep(s, AT, { ...draft("ada", true), id: "one" });
  Box.keep(s, AT + "2", { ...draft("ada"), id: "two" });
  Box.renew(s, "ada", "three");
  assert.equal(Box.kept(s, AT, "ada")?.id, "three");
  assert.equal(Box.kept(s, AT + "2", "ada")?.id, "two");
});

void test("an answer keeps the branch it was given for", () => {
  const s = store();
  Box.keep(s, AT, { ...draft("ada"), choice: "APPROVE", base: "tides" });
  assert.equal(Box.kept(s, AT, "ada")?.base, "tides");
});

void test("only an approval kept for the branch it merges into now is one: Back can choose any other again", () => {
  const given = { ...draft("ada"), choice: "APPROVE", base: "tides" };
  assert.equal(Box.approves(given, "tides"), true);
  assert.equal(Box.approves(given, "main"), false);
  assert.equal(Box.approves({ ...given, choice: "" }, "tides"), false);
  assert.equal(Box.approves(undefined, "tides"), false);
});

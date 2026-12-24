// What a list of keys says once one was removed (src/lib/keys-removed.ts): never that nothing can use it, since it
// still works at its service.
import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { keyNamed, removedPath, removedText } from "../src/lib/keys-removed.ts";

const at = (path: string): URL => new URL(path, "https://githost.test");
const said = (name: string, hosts: readonly string[]): string =>
  removedText(at(removedPath("/settings/keys", { name, hosts })));

void test("names where the key still works: one place, or each of several", () => {
  strictEqual(
    said("DEPLOY", ["api.example.com"]),
    "githost has forgotten DEPLOY, and nothing can use it through githost. The key itself still works at api.example.com until you end it there.",
  );
  strictEqual(
    said("NPM", ["a.example.com", "b.example.com", "c.example.com"]),
    "githost has forgotten NPM, and nothing can use it through githost. The key itself still works at a.example.com, b.example.com, and c.example.com until you end it there.",
  );
});

void test("without its hosts, as on a reload much later, it still says the key works", () => {
  strictEqual(
    removedText(at("/settings/keys?did=removed&key=DEPLOY")),
    "githost has forgotten DEPLOY, and nothing can use it through githost. The key itself still works at its service until you end it there.",
  );
});

void test("only a key's name is said back from the address", () => {
  strictEqual(keyNamed(at("/x?key=deploy_1")), "deploy_1");
  strictEqual(keyNamed(at("/x?key=Call+this+number")), undefined);
  strictEqual(
    removedText(at("/x?key=Call+this+number")).startsWith(
      "githost has forgotten the key, and",
    ),
    true,
  );
});

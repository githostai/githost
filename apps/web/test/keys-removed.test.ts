// What a list of keys says once one was removed (src/lib/keys-removed.ts): never that nothing can use it, since it
// still works at its service.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  keyNamed,
  removedKey,
  removedPath,
  removedText,
  stillListed,
} from "../src/lib/keys-removed.ts";
import { stamped, without } from "../src/lib/flash.ts";

const at = (path: string): URL => new URL(path, "https://githost.test");
const said = (name: string, hosts: readonly string[]): string =>
  removedText(at(removedPath("/settings/keys", { name, number: 3, hosts })));

void test("names where the key still works: one place, or each of several", () => {
  strictEqual(
    said("DEPLOY", ["api.example.com"]),
    "githost has forgotten the DEPLOY saved here, and nothing can use that one anymore. The key itself still works at api.example.com until you end it there.",
  );
  strictEqual(
    said("NPM", ["a.example.com", "b.example.com", "c.example.com"]),
    "githost has forgotten the NPM saved here, and nothing can use that one anymore. The key itself still works at a.example.com, b.example.com, and c.example.com until you end it there.",
  );
});

void test("without its hosts, as on a reload much later, it still says the key works", () => {
  strictEqual(
    removedText(at("/settings/keys?did=removed&key=DEPLOY")),
    "githost has forgotten the DEPLOY saved here, and nothing can use that one anymore. The key itself still works at its service until you end it there.",
  );
});

void test("while other places save the name, it says so in place of what nothing can use", () => {
  strictEqual(
    removedText(at("/settings/keys?did=removed&key=NPM"), "2 other places"),
    "githost has forgotten the NPM saved here. The name is still saved in 2 other places, listed below. The key itself still works at its service until you end it there.",
  );
});

void test("only a key's name is said back from the address", () => {
  strictEqual(keyNamed(at("/x?key=deploy_1")), "deploy_1");
  strictEqual(keyNamed(at("/x?key=Call+this+number")), undefined);
  strictEqual(
    removedText(at("/x?key=Call+this+number")).startsWith(
      "githost has forgotten the key saved here, and",
    ),
    true,
  );
});

void test("which key was removed, for where else its name is saved: only from the list's own address", () => {
  const path = removedPath("/settings/keys", {
    name: "NPM",
    number: 12,
    hosts: ["a.example.com"],
  });
  deepStrictEqual(removedKey(at(path)), { name: "NPM", number: 12 });
  for (const other of [
    "/x?did=gone&key=NPM&keygone=12",
    "/x?did=removed&keygone=12",
  ])
    strictEqual(removedKey(at(other)), undefined, other);
});

void test("a link from elsewhere can't leave out a key that's still here", async () => {
  const link = at("/settings/keys?did=removed&key=NPM&keygone=7");
  strictEqual(await stamped(link, undefined), false);
  deepStrictEqual(removedKey(at(without(link))), {
    name: "NPM",
    number: undefined,
  });
  strictEqual(stillListed(link, [{ name: "NPM" }]), true);
  strictEqual(stillListed(link, [{ name: "NPM_2" }]), false);
});

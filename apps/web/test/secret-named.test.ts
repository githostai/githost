// Which searches are told that Search looks in no keys or secrets (src/lib/search/secret-named.ts).
import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { secretNamed } from "../src/lib/search/secret-named.ts";

void test("a key's name reads as one, and a repository's, an agent's or a word doesn't", () => {
  for (const q of ["CLOUDFLARE_API_TOKEN", "NPM_TOKEN", "S3_KEY_2"])
    strictEqual(secretNamed(q), true, q);
  for (const q of ["box-trial-9", "README", "npm_token", "API KEY_A", "_A", ""])
    strictEqual(secretNamed(q), false, q);
});

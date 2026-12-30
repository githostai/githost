#!/usr/bin/env node
// Makes the key that signs the list of githost-runner's releases (apps/auth/src/release/runner-list.ts), once:
//
//   node scripts/release/list-key.ts <file>
//
// The private key goes to a new file that only its owner can read, and is never printed. What's printed is the public
// key, which githost's source has.
import { webcrypto } from "node:crypto";
import { writeFileSync } from "node:fs";

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("list-key.ts <file>");
const pair = await webcrypto.subtle.generateKey("Ed25519", true, [
  "sign",
  "verify",
]);
if (!("privateKey" in pair)) throw new Error("no pair of keys was made");
const base64 = async (
  format: "pkcs8" | "raw",
  key: webcrypto.CryptoKey,
): Promise<string> =>
  Buffer.from(await webcrypto.subtle.exportKey(format, key)).toString("base64");
// "wx": a key that's there already is never written over.
writeFileSync(file, `${await base64("pkcs8", pair.privateKey)}\n`, {
  mode: 0o600,
  flag: "wx",
});
console.log(await base64("raw", pair.publicKey));

// A port grant (src/port-grant.ts) opens for what auth signed, for a minute, and for nothing altered; and an
// app's address (src/app-address.ts) names one port of one agent's machine, or nothing.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { it } from "node:test";
import {
  appOrigin,
  appPath,
  formatAppLabel,
  parseAppHost,
  parseAppLabel,
} from "../src/app-address.ts";
import { importSigningKey } from "../src/claims-sign.ts";
import { openPortGrant, signPortGrant } from "../src/port-grant.ts";

const NOW = 1_800_000_000_000;
const AT = { agentId: 1_099_511_630_193, runnerId: "r1", by: 7, port: 5173 };

async function keyPair(kid: string) {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  });
  const { d = "", x = "" } = jwk;
  const ring = JSON.stringify([
    { kid, privateJwk: { kty: "OKP", crv: "Ed25519", d, x } },
  ]);
  return {
    signing: await importSigningKey(ring, { iss: "auth", ring: "service" }),
    open: await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x },
      { name: "Ed25519" },
      false,
      ["verify"],
    ),
  };
}

void it("opens within its minute, and not after", async () => {
  const { signing, open } = await keyPair("k1");
  const keys = new Map([["k1", open]]);
  const { grant, exp } = await signPortGrant(signing, AT, NOW);
  assert.deepEqual(await openPortGrant(keys, grant, NOW), { ...AT, exp });
  assert.equal(await openPortGrant(keys, grant, NOW + 66_000), undefined);
});

void it("names a person's own codespace as its address does, and never as an agent's", async () => {
  const { signing, open } = await keyPair("k1");
  const keys = new Map([["k1", open]]);
  const own = {
    codespace: "my-app-0123456789abcdef",
    runnerId: "r2",
    by: 7,
    port: 3000,
  };
  const { grant, exp } = await signPortGrant(signing, own, NOW);
  assert.deepEqual(await openPortGrant(keys, grant, NOW), { ...own, exp });
  // Signed naming both, or a name no codespace has: no grant. Named alone, as signPortGrant does: one.
  for (const [said, opens] of [
    [{ v: 1, a: 1, c: own.codespace, r: "r2", b: 7, p: 3000 }, false],
    [{ v: 1, c: "m1", r: "r2", b: 7, p: 3000 }, false],
    [{ v: 1, c: own.codespace, r: "r2", b: 7, p: 3000 }, true],
  ] as const) {
    const payload = Buffer.from(
      JSON.stringify({ ...said, e: NOW + 60_000, k: "k1" }),
    ).toString("base64url");
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        signing.key,
        new TextEncoder().encode("githost port grant v1\n" + payload),
      ),
    );
    const text =
      "ghp1." + payload + "." + Buffer.from(sig).toString("base64url");
    assert.equal((await openPortGrant(keys, text, NOW)) !== undefined, opens);
  }
});

void it("doesn't open altered, or signed by anyone else", async () => {
  const { signing, open } = await keyPair("k1");
  const other = await keyPair("k1");
  const keys = new Map([["k1", open]]);
  const { grant } = await signPortGrant(signing, AT, NOW);
  const [head = "", payload = "", signature = ""] = grant.split(".");
  const said: unknown = JSON.parse(
    Buffer.from(payload, "base64url").toString(),
  );
  const altered = Buffer.from(
    JSON.stringify({ ...Object(said), p: 22 }),
  ).toString("base64url");
  assert.equal(
    await openPortGrant(keys, `${head}.${altered}.${signature}`, NOW),
    undefined,
  );
  const forged = await signPortGrant(other.signing, AT, NOW);
  assert.equal(await openPortGrant(keys, forged.grant, NOW), undefined);
  for (const text of [
    "",
    "ghp1.",
    "ghp1.a.b",
    grant + ".x",
    grant.slice(0, -4),
  ])
    assert.equal(await openPortGrant(keys, text, NOW), undefined);
});

void it("an address says one port of one machine, both ways", () => {
  const at = { agentId: 12_345, port: 3000 };
  assert.equal(formatAppLabel(at), "m9ix-3000");
  assert.deepEqual(parseAppLabel("m9ix-3000"), at);
  assert.equal(appOrigin(at, "apps.example"), "https://m9ix-3000.apps.example");
  assert.equal(
    appOrigin(at, "localhost:8787"),
    "http://m9ix-3000.localhost:8787",
  );
  assert.deepEqual(parseAppHost("M9IX-3000.apps.example", "apps.example"), at);
  for (const label of [
    "m9ix",
    "m9ix-",
    "m-3000",
    "m9ix-03000",
    "m9ix-65536",
    "x-m9ix-3000",
    "harper-m9ix-3000",
  ])
    assert.equal(parseAppLabel(label), undefined, label);
  for (const host of [
    "apps.example",
    "m9ix-3000.apps.example.evil",
    "a.m9ix-3000.apps.example",
  ])
    assert.equal(parseAppHost(host, "apps.example"), undefined, host);
});

void it("a path stays on its own address", () => {
  assert.equal(appPath("/a?b=1#c"), "/a?b=1#c");
  for (const path of ["//evil", "/\\evil", "https://evil", "", "a", "/a\nb"])
    assert.equal(appPath(path), "/", path);
});

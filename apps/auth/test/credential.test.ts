// The credential format's pure parts: what verify refuses on shape alone, and how a stored row
// decodes. The tail-swap case at the object (a real token, its tail changed to another real
// account's id, refused there with that account's storage untouched) is the verify body's test,
// replayed from its fixture.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Credential from "../src/credential/credential.ts";

const SECRET = "A".repeat(43);

void describe("mint", () => {
  void it("starts a fine-grained personal token as GitHub's tools expect one, and a full one ghp_", () => {
    const fine = Credential.mint("p", 101, false);
    assert.match(fine, /^github_pat_[A-Za-z0-9_-]{43}\.1\.101$/);
    assert.match(
      Credential.mint("p", 101, true),
      /^ghp_[A-Za-z0-9_-]{43}\.1\.101$/,
    );
    // Read back as the same kind: what it may do is its row's to say.
    assert.equal(Credential.verifiable(fine)?.kind, "p");
    // Only a personal token is ever fine-grained in its text: a session with limits keeps its start.
    assert.match(Credential.mint("m", 101, false), /^ghm_/);
  });
});

void describe("verifiable", () => {
  void it("takes personal, session, connector-access and agent-session tokens", () => {
    for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_", "gha_"]) {
      const parsed = Credential.verifiable(prefix + SECRET + ".1.101");
      assert.notEqual(parsed, null, prefix);
      assert.equal(parsed?.accountId, 101);
    }
  });

  void it("refuses on shape alone, the same way whatever the shape", () => {
    const refused = [
      // a login after the secret, where the version and id go: one that exists, and one that doesn't
      "ghp_" + SECRET + "mona",
      "ghp_" + SECRET + "nobody-at-all",
      // a job token, repo's; a runner credential; a refresh token; a code
      "ghs_" + SECRET + ".1.101",
      "ghn_" + SECRET + ".1.101",
      "ghr_" + SECRET + ".1.101",
      "ghc_" + SECRET + ".1.101",
      // a version this release doesn't mint
      "ghp_" + SECRET + ".2.101",
      // GitHub's own fine-grained token
      "github_pat_" + "A".repeat(22) + "_" + "b".repeat(59),
      // not a token, and an id past the safe range
      "",
      "ghp_" + SECRET + ".1.99999999999999999",
    ];
    for (const token of refused)
      assert.equal(Credential.verifiable(token), null, token);
  });

  void it("has one refusal body", () => {
    assert.deepEqual(Credential.BAD_CREDENTIALS, {
      type: "bad_credentials",
      message: "Bad credentials",
    });
  });
});

void describe("hash", () => {
  void it("covers the tail: the same secret under another id hashes differently", async () => {
    const mine = await Credential.hash("ghp_" + SECRET + ".1.101");
    const swapped = await Credential.hash("ghp_" + SECRET + ".1.102");
    assert.match(mine, /^[0-9a-f]{64}$/);
    assert.notEqual(mine, swapped);
  });
});

const row: Credential.Row = {
  accountId: 101,
  tokenId: "t1",
  kind: "p",
  name: "ci",
  hash: "00",
  full: 0,
  permissions: '{"contents":"read"}',
  repositories: "[7]",
  refs: '["refs/heads/main"]',
  paths: null,
  agentsOrg: null,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
  createdAt: 0,
  openedBy: null,
  madeBy: 101,
  madeWith: "token",
  ownHands: 0,
  appId: null,
  originBy: null,
  originAt: null,
  madeWithId: "t-maker",
};

void describe("fromRow", () => {
  void it("decodes a row", () => {
    const token = Credential.fromRow(row);
    assert.equal(token.full, false);
    assert.deepEqual(token.permissions, { contents: "read" });
    assert.deepEqual(token.repositories, [7]);
    assert.deepEqual(token.refs, ["refs/heads/main"]);
    assert.equal(token.paths, null);
    assert.equal(
      Credential.fromRow({ ...row, repositories: '"all"' }).repositories,
      "all",
    );
  });

  void it("throws on a damaged row rather than pass it for a token", () => {
    for (const damaged of [
      { ...row, permissions: '{"contents":"admin"}' },
      { ...row, permissions: "[]" },
      { ...row, repositories: '["7"]' },
      { ...row, repositories: "1.5" },
      { ...row, refs: '"refs/heads/main"' },
      { ...row, paths: "[1]" },
      { ...row, madeWith: "guess" },
    ])
      assert.throws(() => Credential.fromRow(damaged), /malformed/);
  });
});

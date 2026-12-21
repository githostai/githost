// The codespaces aspect's contract fixtures: who may read or change an account's Codespaces secrets, and
// the claim auth signs for its keys object. No secret's value is ever here.
import type * as CodespacesOps from "../../src/codespaces/codespaces.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const claim = {
  name: "a person may read their own codespace secrets, and is given the claim to",
  method: "POST",
  route: "/codespaces/claim",
  path: "/codespaces/claim",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { for: "codespaces", write: false },
  status: 200,
  answer: {
    token: "",
    actor: {
      by: { kind: "user", id: ACCOUNTS.person, owner: null, chain: [] },
      through: { kind: "signed-in", id: null, session: null },
      login: "person",
    },
  },
  match: ["actor"],
} satisfies Fixture<CodespacesOps.ClaimBody, CodespacesOps.ClaimAnswer>;

const claimElsewhere = {
  name: "someone else may not read my codespace secrets",
  method: "POST",
  route: "/codespaces/claim",
  path: "/codespaces/claim",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { for: "codespaces", write: false },
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<CodespacesOps.ClaimBody, CodespacesOps.ClaimAnswer>;

const CODESPACES_FIXTURES = { claim, claimElsewhere };

export { CODESPACES_FIXTURES };

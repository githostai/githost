// Who can still get into a repository once a role there is taken away (githost/githost#1071).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  rowOf,
  stillIn,
  teamLeft,
  type Reaching,
} from "../src/lib/still-in.ts";

const person = (login: string, sources: Reaching["sources"]): Reaching => ({
  login,
  type: "User",
  sources,
});
const core = { kind: "team", team: "core", role: "write" } as const;
const base = { kind: "org", role: "read" } as const;
const owns = { kind: "org", owns: true, role: "admin" } as const;
const on = (login: string, type: "User" | "Bot" = "User") => ({ login, type });

void test("somebody with another way in still has the highest it gives; nobody listed has none", () => {
  const rows = [person("Ruth", [core, base])];
  assert.deepEqual(stillIn(rowOf(rows, "ruth")), {
    login: "Ruth",
    role: "write",
    sources: [core, base],
  });
  assert.equal(stillIn(rowOf(rows, "noor")), undefined);
});

void test("without base permissions, those of the team who get in another way are named, and nobody else", () => {
  const rows = [
    person("mara", [owns]),
    person("ruth", [{ kind: "direct", role: "read" }]),
    person("tomas", [core]),
  ];
  const left = teamLeft([on("mara"), on("ruth"), on("noor")], rows, true);
  assert.equal(left.base, undefined);
  assert.deepEqual(
    left.people.map((p) => [p.login, p.role]),
    [
      ["mara", "admin"],
      ["ruth", "read"],
    ],
  );
  assert.equal(left.more, false);
});

void test("with base permissions, everyone keeps those, and only somebody with more is named", () => {
  const rows = [
    person("mara", [owns]),
    person("noor", [base]),
    person("ruth", [core, base]),
  ];
  const left = teamLeft([on("noor"), on("ruth")], rows, true);
  assert.equal(left.base, "read");
  assert.deepEqual(
    left.people.map((p) => p.login),
    ["ruth"],
  );
});

void test("an organization's owner isn't taken for its base permissions", () => {
  assert.equal(teamLeft([], [person("mara", [owns])], true).base, undefined);
});

void test("an agent on the team is never named: the team gave it nothing", () => {
  const bot: Reaching = {
    login: "harbor/lead",
    type: "Bot",
    sources: [{ kind: "direct", role: "write" }],
  };
  assert.deepEqual(
    teamLeft([on("harbor/lead", "Bot")], [bot], true).people,
    [],
  );
});

void test("a list that isn't everyone says there may be more", () => {
  assert.equal(teamLeft([on("ruth")], [], false).more, true);
});

// "Where should it work?" on the new-agent form (lib/new-agent.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NO_REPOSITORY,
  ownersOf,
  repoParts,
  typedRepos,
  whyNotGiven,
} from "../src/lib/new-agent.ts";

void test("each repository typed is named once, however it's written", () => {
  assert.deepEqual(typedRepos(["", "  "]), []);
  assert.deepEqual(typedRepos([" ada/site ", "Ada/Site", "acme/host"]), [
    "ada/site",
    "acme/host",
  ]);
  assert.deepEqual(typedRepos(["ada/site, acme/host acme/docs"]), [
    "ada/site",
    "acme/host",
    "acme/docs",
  ]);
  assert.deepEqual(
    typedRepos(["https://githost.example/ada/site.git", "https://x.dev/a/b/"]),
    ["ada/site", "a/b"],
  );
});

void test("only an owner and a name is a repository", () => {
  assert.deepEqual(repoParts("ada/site"), { owner: "ada", name: "site" });
  for (const typed of ["site", "ada/", "/site", "ada/site/tree"])
    assert.equal(repoParts(typed), null, typed);
});

void test("one that doesn't exist and one that can't be seen are answered alike", () => {
  const errors = [NO_REPOSITORY, 7].map((id) => ({
    resource: "Repository",
    field: String(id),
    code: "missing" as const,
    message: `There's no repository ${String(id)} that you can see`,
  }));
  const [gone, hidden] = whyNotGiven(
    ["acme/billing", "acme/secret"],
    [NO_REPOSITORY, 7],
    errors,
    null,
  );
  assert.equal(gone?.why?.replace("acme/billing", "acme/secret"), hidden?.why);
  assert.match(
    gone?.why ?? "",
    /^No repository by that name that you can see\./,
  );
});

void test("the reason is beside the repository it's about, and the others have none", () => {
  const got = whyNotGiven(
    ["ada/site", "acme/host", "site"],
    [1, 2, NO_REPOSITORY],
    [
      {
        resource: "Repository",
        field: "2",
        code: "custom",
        message:
          "You don't administer acme/host, so you can't give an agent access to it. Ask an owner of acme",
      },
      { resource: "Repository", field: String(NO_REPOSITORY), code: "missing" },
    ],
    null,
  );
  assert.deepEqual(got, [
    { typed: "ada/site", why: null, key: null },
    {
      typed: "acme/host",
      key: "refused",
      why: "You don't administer acme/host, so you can't give an agent access to it. Ask an owner of acme.",
    },
    {
      typed: "site",
      key: "bad-name",
      why: "Name it by its owner and its name, such as maya/field-notes.",
    },
  ]);
});

void test("the owners named are each counted once, whatever their case, and a name with no owner isn't one", () => {
  assert.deepEqual(
    ownersOf(["harbor/host", "Harbor/docs", "mara/garden", "nonsense"]),
    ["harbor", "mara"],
  );
  assert.deepEqual(ownersOf([]), []);
});

void test("an organization's agent: its own missing repository, and another owner's that isn't public", () => {
  const missing = (id: number) => ({
    resource: "Repository",
    field: String(id),
    code: "missing" as const,
  });
  const [own, other] = whyNotGiven(
    ["harbor/gone", "ada/private"],
    [5, 6],
    [missing(5), missing(6)],
    "harbor",
  );
  assert.equal(
    own?.why,
    "harbor has no repository by that name that you can see.",
  );
  assert.match(
    other?.why ?? "",
    /^No public repository by that name that you can see\. In another owner's repositories, harbor's agents are named only where they're public\./,
  );
});

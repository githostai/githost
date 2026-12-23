// What a notice about an agent asks of its reader (lib/inbox/subject.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { askOf, isPeopleNews } from "../src/lib/inbox/subject.ts";

void test("a notice about an agent offers the act its link opens", () => {
  const at = (html_url: string) => askOf({ type: "AccountNotice", html_url });
  assert.equal(at("/orgs/harbor/settings/billing#machines"), "See the limit");
  assert.equal(at("https://githost.test/settings/billing"), undefined);
  assert.equal(at("/settings/runners"), "Sign it in again");
  assert.equal(at("/settings/codespaces"), "Set it again");
  assert.equal(at("/agents/mona/scout?tab=sessions&fund=1#fund"), "Fund");
  assert.equal(at("/agents/mona/scout?tab=sessions&start=1"), "Start it again");
  assert.equal(at("/agents/mona/scout"), undefined);
  assert.equal(at("/agents/mona/scout?tab=sessions"), "scout's page");
  assert.equal(at("/mona/atlas/issues/12"), "Open #12");
  assert.equal(at("/mona/atlas/pull/3"), "Open #3");
  assert.equal(at("/search?type=issues&q=is%3Aopen"), "See your open work");
  assert.equal(
    at(
      "/search?type=issues&q=is%3Aopen%20assignee%3Amona%2Fscout%20involves%3Amona%2Fscout",
    ),
    "See its open work",
  );
  assert.equal(
    at("/agents/kelp/diver?tab=sessions&start=1&ways=1"),
    "Set one up",
  );
  assert.equal(
    askOf({ type: "Issue", html_url: "/agents/a?start=1" }),
    undefined,
  );
});

void test("news of an organization's people isn't a warning", () => {
  const is = (html_url: string, type = "AccountNotice") =>
    isPeopleNews({ type, html_url });
  assert.equal(is("https://githost.ai/orgs/harbor/people"), true);
  assert.equal(is("/orgs/harbor/people"), true);
  assert.equal(is("/agents/mona/scout?start=1"), false);
  assert.equal(is("/orgs/harbor/settings/people"), false);
  assert.equal(is("/orgs/harbor/people", "Incident"), false);
});

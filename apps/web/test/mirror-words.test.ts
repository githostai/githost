// A mirror's failed push in words: each reason people meet said plainly, the rest kept as recorded.
import assert from "node:assert/strict";
import test from "node:test";
import { readPlace } from "@githost/lib/key-place";
import {
  freeKeyName,
  mirrorPlace,
  remoteParts,
} from "../src/lib/mirror-form.ts";
import { pushFailure } from "@githost/repo/mirror-words";

const H = "github.com";
const said = (error: string): string => pushFailure(error, H).said;

void test("the reasons people meet, in plain words", () => {
  assert.match(
    said("the remote answered 401 to discovery: Invalid username or token"),
    /^github\.com refused the key\./,
  );
  // githost's own key door, as it answered on githost.ai (githost#1115): GitHub was never asked.
  const door = (why: string): string =>
    `the remote answered 403 to discovery: {"message":"githost: ${why}","error":"githost: ${why}"}`;
  assert.match(
    said(door("GH_TOKEN goes only in authorization (bearer)")),
    /^githost stopped the push: the key isn't saved for a Basic sign-in/,
  );
  assert.equal(
    said(door("GH_TOKEN may not be used for GET /a/b.git/info/refs")),
    "githost stopped the push: GH_TOKEN may not be used for GET /a/b.git/info/refs. Change that on the key's page.",
  );
  assert.match(
    said("the remote answered 403 to discovery: Permission denied"),
    /^The key can't write to that repository on github\.com\./,
  );
  assert.match(
    said("the remote answered 404 to discovery: Not Found"),
    /no repository at that path/,
  );
  assert.equal(
    said("the remote answered 502 to discovery: bad gateway"),
    "github.com wasn't found, or didn't answer.",
  );
  assert.equal(
    said("engine: io: failed to lookup address information (dns)"),
    "github.com wasn't found, or didn't answer.",
  );
  assert.match(
    said("refs/heads/main: not a fast-forward; a mirror never forces"),
    /has commits this one doesn't/,
  );
  assert.match(
    said(
      "refs/tags/v1: the remote has this tag at another commit; a mirror doesn't move tags",
    ),
    /doesn't move tags/,
  );
  assert.match(
    said("engine: a mirror pushes only from a Container, through the key door"),
    /^This githost doesn't push to other hosts/,
  );
});

void test("what the other side turned down after it let the push in", () => {
  // GitHub's words, as people have quoted them in public; GH006's are in its documentation too (githost#1115). None of
  // them has been seen from here.
  assert.match(
    said(
      "refs/heads/main: refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope",
    ),
    /^github\.com won't let this key change workflow files, and this push has one\. Give the key write access to Workflows there/,
  );
  assert.match(
    said(
      "refs/heads/main: protected branch hook declined\nerror: GH006: Protected branch update failed for refs/heads/main.\nerror: Changes must be made through a pull request.",
    ),
    /^That branch is protected on github\.com/,
  );
  const rule = pushFailure(
    "refs/heads/main: push declined due to repository rule violations\nerror: GH013: Repository rule violations found for refs/heads/main.\n- Push cannot contain secrets",
    H,
  );
  assert.match(rule.said, /^A rule for that repository .*under Details\.$/);
  assert.match(rule.details, /Push cannot contain secrets/);
  // Whatever else it says there, "connect" in its words isn't a host that didn't answer.
  assert.match(
    said("refs/heads/main: failed to update ref\nPlease reconnect later"),
    /^github\.com didn't take the push\. What it said is/,
  );
  assert.match(
    said(
      "the remote answered 403 to discovery: This repository was archived so it is read-only.",
    ),
    /^That repository is archived on github\.com/,
  );
  assert.match(
    said("couldn't tell whether the remote is private: it answered 301"),
    /has moved/,
  );
});

void test("a private repository's mirror says why nothing was sent", () => {
  assert.match(
    said(
      "engine: the remote is public, and this repository isn't: nothing was sent",
    ),
    /^Anybody can read that repository on github\.com, and this one is private\. Nothing was sent\./,
  );
  for (const why of ["it answered 503", "timeout: connect"])
    assert.equal(
      said(`couldn't tell whether the remote is private: ${why}`),
      "githost couldn't tell whether that repository on github.com is private, so nothing was sent.",
    );
  // The second is as releases before githost#1115 recorded it.
  for (const stored of [
    "the repository isn't public, and was when the mirror was set up: a person has to ask for a push",
    "the repository isn't public, so it isn't mirrored",
  ])
    assert.match(said(stored), /^This repository is private now/);
  assert.match(
    said(
      "whoever set the mirror up can't reach this repository now, and it isn't public: nothing was sent",
    ),
    /^Whoever set the mirror up can't reach this repository now/,
  );
  assert.match(
    said(
      "not started: couldn't tell whether whoever set the mirror up can still reach this repository",
    ),
    /^githost couldn't tell whether whoever set the mirror up can still reach/,
  );
  assert.match(
    said("the remote answered 301 to discovery: "),
    /has moved\. Set the mirror up again/,
  );
});

void test("anything else is said as not taken, with what was recorded behind Details", () => {
  const f = pushFailure(
    "not started: engine: the remote answered 418 to the push: a teapot",
    H,
  );
  assert.equal(f.said, "github.com didn't take the push.");
  assert.equal(f.details, "the remote answered 418 to the push: a teapot");
});

void test("a key pasted for a mirror goes to that repository, as git signs in, to push alone", () => {
  assert.deepEqual(remoteParts("https://GitHub.com/octo/my.site.git"), {
    host: "github.com",
    path: "octo/my.site",
  });
  for (const bad of [
    "",
    "github.com/octo",
    "octo/site",
    "github.com/a/b/c",
    "git@github.com:a/b",
  ])
    assert.equal(remoteParts(bad), undefined, bad);
  const place = mirrorPlace({ host: "github.com", path: "octo/my.site" });
  // What repo reads it as is what's asked for: nothing refused, and nothing dropped.
  assert.deepEqual(readPlace(place), place);
  assert.deepEqual(
    place.calls?.map((c) => `${c.method} ${c.path}`),
    [
      "GET /octo/my.site.git/info/refs",
      "POST /octo/my.site.git/git-receive-pack",
    ],
  );
  assert.equal(freeKeyName([]), "MIRROR_KEY");
  assert.equal(freeKeyName(["mirror_key", "MIRROR_KEY_2"]), "MIRROR_KEY_3");
});

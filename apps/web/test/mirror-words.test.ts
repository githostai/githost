// A mirror's failed push in words: each reason people meet said plainly, the rest kept as recorded.
import assert from "node:assert/strict";
import test from "node:test";
import { pushFailure } from "../src/lib/repo/mirror-words.ts";

const H = "github.com";
const said = (error: string): string => pushFailure(error, H).said;

void test("the reasons people meet, in plain words", () => {
  assert.match(
    said("the remote answered 401 to discovery: Invalid username or token"),
    /^github\.com refused the key\./,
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

void test("anything else is said as not taken, with what was recorded behind Details", () => {
  const f = pushFailure(
    "not started: engine: refs/heads/main: protected branch hook declined",
    H,
  );
  assert.equal(f.said, "github.com didn't take the push.");
  assert.equal(f.details, "refs/heads/main: protected branch hook declined");
});

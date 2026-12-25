import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeletedWith, FoundThere } from "@githost/lib/codespace-deleted";
import type { KeptWork } from "@githost/lib/inbound";
import {
  endingWords,
  goesWithMachine,
  leftByRevoked,
  leftElsewhere,
  leftOutWords,
  leftWorkOf,
  leftWorkWords,
  retiringRevokedWords,
  savedOn,
  wentUnbegunWords,
  wentWords,
} from "../src/lib/account/left-work.ts";

const kept = (
  result: "nothing" | "skipped" | "failed" | null,
  repo = "atlas",
  repository = `ada/${repo}`,
): KeptWork => ({
  repo,
  repository,
  ref: result === null ? "ended/ada/scribe/atlas" : null,
  sha: null,
  result,
  notes: [],
});
const said = (
  work: "saved" | "later" | "left" | "none" | "gone" | null,
  results: readonly ReturnType<typeof kept>[] | null,
  on: string | null = "harbor",
  place: string | null = null,
  state = "ended",
) =>
  leftWorkWords(
    leftWorkOf({
      id: "s1",
      nativeId: "n1",
      state,
      runner: "r1",
      place,
      retiredWork: work,
      kept: results,
      deletedWith: null,
    }),
    on,
  );

void test("work a retire or a stop couldn't save is never said to be saved, and says where it is", () => {
  assert.deepEqual(said(null, [kept("failed"), kept(null)]), {
    line: "What it hadn't pushed couldn't be saved to githost. It's only in its folder on harbor.",
    more: "See what, and why",
    warn: true,
  });
  assert.equal(
    said(null, [kept("failed")], null)?.line,
    "What it hadn't pushed couldn't be saved to githost. It's only in its folder where it ran.",
  );
  assert.equal(
    said(null, [kept("failed")], null, "githost")?.line,
    "What it hadn't pushed couldn't be saved to githost. It's still in its folder on githost's own machine, and it is told so when it next starts.",
  );
  assert.equal(
    said(null, [kept("failed"), kept("failed", "/")])?.line,
    "What it hadn't pushed couldn't be saved, and may be lost.",
  );
});

void test("a save refused for a key says so, and the agent's page has it until it starts again (githost#902)", () => {
  const refused: KeptWork = {
    ...kept("failed"),
    notes: [
      "githost didn't take the push to https://githost.example/ada/atlas.git: unpack ok; ng refs/heads/ended/ada/scribe/1 push declined due to repository rule violations",
    ],
  };
  const one = (
    id: string,
    state: string,
    results: readonly KeptWork[] | null,
  ) => ({
    id,
    nativeId: id,
    state,
    runner: `r-${id}`,
    place: "githost",
    retiredWork: null,
    kept: results,
    deletedWith: null,
  });
  const [left] = leftElsewhere([one("s1", "ended", [refused])]);
  assert.ok(left !== undefined);
  assert.equal(
    leftWorkWords(left, null, "an earlier session", false, "scribe")?.line,
    "What an earlier session hadn't pushed couldn't be saved to githost, because something in it looks like a key or a secret. It's still in its folder on githost's own machine, and scribe is told so when scribe next starts.",
  );
  // Started again, the agent has it back and was told.
  assert.deepEqual(
    leftElsewhere([one("s2", "running", null), one("s1", "ended", [refused])]),
    [],
  );
  // Refused for anything else, no key is named.
  assert.doesNotMatch(said(null, [kept("failed")])?.line ?? "", /key/);
});

void test("what was saved is named by its repository, not the folder it was in", () => {
  const ref = "ended/ada/scribe/atlas";
  assert.deepEqual(
    savedOn([
      kept(null),
      kept(null, "atlas.wiki"),
      kept("nothing", "docs"),
      kept("failed", "tide"),
      { ...kept(null, "old"), repository: undefined },
    ]),
    [
      { repo: "ada/atlas", ref },
      { repo: "ada/atlas.wiki", ref },
    ],
  );
  assert.deepEqual(savedOn(null), []);
});

void test("a retired agent's work in a codespace: waiting for its next start, tried again, staying there, or gone", () => {
  assert.deepEqual(said("later", null), {
    line: "What it hadn't pushed is saved nowhere but in the codespace harbor. githost saves it when harbor next starts.",
    more: null,
    warn: false,
  });
  assert.equal(
    said("later", [kept("failed")])?.line,
    "What it hadn't pushed couldn't be saved yet. It's in its folder on harbor, and githost tries again.",
  );
  assert.equal(
    said("left", [kept("skipped")])?.line,
    "What it hadn't pushed couldn't be saved to githost. It's only in its folder on harbor.",
  );
  assert.equal(
    said("gone", null)?.line,
    "harbor was deleted before what it hadn't pushed was saved.",
  );
  assert.equal(
    said("none", null)?.line,
    "Its folder was gone before what it hadn't pushed could be saved.",
  );
});

void test("saved says where; a clone githost never had, or nothing left, says nothing", () => {
  assert.deepEqual(said("saved", [kept(null)]), {
    line: "What it hadn't pushed is saved.",
    more: "See where",
    warn: false,
  });
  // A wiki's readers see one branch of it, so a page kept on another is named (githost/program#477).
  assert.deepEqual(said("saved", [kept(null), kept(null, "atlas.wiki")]), {
    line: "What it hadn't pushed is saved, with changes to the wiki that aren't published.",
    more: "See where",
    warn: false,
  });
  // A save that leaves files out has a branch, and those files are on no branch.
  assert.deepEqual(said("saved", [{ ...kept(null), leftOut: 2 }]), {
    line: "What it hadn't pushed is saved. 2 files couldn't be saved, and are only in its folder on harbor.",
    more: "See which",
    warn: true,
  });
  assert.equal(
    said("saved", [{ ...kept("nothing"), leftOut: 1 }])?.line,
    "1 file couldn't be saved, and is only in its folder on harbor.",
  );
  assert.equal(said(null, [kept("skipped"), kept("nothing")]), null);
  assert.equal(said("saved", [kept("nothing")]), null);
  assert.equal(said(null, null), null);
  // Its session ends only once the codespace answers: said before then too, asleep or not.
  assert.equal(
    said(null, null, "harbor", "codespace", "stopping")?.line,
    "What it hadn't pushed isn't saved yet. If the codespace harbor is asleep, that's done when it next starts.",
  );
  // On githost's own machine nothing has to start for it.
  assert.equal(
    said("later", null, null, "githost")?.line,
    "What it hadn't pushed is being saved.",
  );
});

void test("what a live agent left in a codespace it no longer runs in: only what's still there, and not where it went back to", () => {
  const ran = (
    id: string,
    runner: string,
    retiredWork: "saved" | "later" | "left" | "none" | "gone" | null,
    state = "ended",
    nativeId: string | null = id,
  ) => ({
    id,
    nativeId,
    runner,
    state,
    place: "codespace",
    retiredWork,
    kept: null,
    deletedWith: null,
  });
  const left = (...sessions: ReturnType<typeof ran>[]) =>
    leftElsewhere(sessions).map((w) => w.session);
  assert.deepEqual(
    left(
      ran("s9", "laptop", null, "running"),
      ran("s8", "harbor", "later"),
      ran("s7", "quay", "left"),
      ran("s6", "harbor", "later"),
    ),
    ["s8", "s7"],
  );
  assert.deepEqual(
    left(ran("s9", "harbor", null, "asleep"), ran("s8", "harbor", "left")),
    [],
  );
  // What its last session saved, while it works somewhere else; not an older one's, nor where it went on in its folder.
  const saving = (...at: Parameters<typeof ran>) => ({
    ...ran(...at),
    kept: [kept(null)],
  });
  const savedLeft = (...sessions: Parameters<typeof leftElsewhere>[0]) =>
    leftElsewhere(sessions).map((w) => w.session);
  assert.deepEqual(
    savedLeft(
      ran("s9", "desk", null, "running"),
      saving("s8", "laptop", null),
      saving("s7", "harbor", "saved"),
    ),
    ["s8"],
  );
  assert.deepEqual(
    savedLeft(
      ran("s9", "laptop", null, "running"),
      saving("s8", "laptop", null),
    ),
    [],
  );
  // A start there that never ran leaves it as it was.
  assert.deepEqual(
    left(ran("s9", "harbor", null, "ended", null), ran("s8", "harbor", "left")),
    ["s8"],
  );
  assert.deepEqual(
    left(
      ran("s9", "laptop", null, "running"),
      ran("s8", "harbor", "saved"),
      ran("s7", "quay", "gone"),
      ran("s6", "pier", "none"),
      ran("s5", "dock", null),
    ),
    [],
  );
  // Being saved right now on githost's own machine: nothing to do about it.
  assert.deepEqual(
    leftElsewhere([{ ...ran("s8", "container", "later"), place: "githost" }]),
    [],
  );
  const [one] = leftElsewhere([ran("s8", "harbor", "later")]);
  assert.ok(one !== undefined);
  assert.equal(
    leftWorkWords(one, "harbor", "an earlier session")?.line,
    "What an earlier session hadn't pushed is saved nowhere but in the codespace harbor. githost saves it when harbor next starts.",
  );
});

void test("a retired agent's folder on githost's own machine isn't said to be there: it goes with its last download", () => {
  const work = leftWorkOf({
    id: "s1",
    nativeId: "n1",
    state: "ended",
    runner: "r1",
    place: "githost",
    retiredWork: "left",
    kept: [kept("failed")],
    deletedWith: null,
  });
  assert.deepEqual(leftWorkWords(work, null, "it", true), {
    line: "What it hadn't pushed couldn't be saved to githost.",
    more: "See what, and why",
    warn: false,
  });
  // Nor is a file that couldn't be read, which nobody can download (githost/githost#985).
  assert.equal(
    leftWorkWords(
      { ...work, work: "saved", failed: false, saved: true, leftOut: 1 },
      null,
      "it",
      true,
    )?.line,
    "What it hadn't pushed is saved. 1 file couldn't be read, and went with its machine.",
  );
});

// Beside its downloads, which don't have them (githost/githost#985): files too large do.
void test("files that couldn't be read are counted apart from the rest that couldn't be saved", () => {
  const { unread, leftOut } = leftWorkOf({
    id: "s1",
    nativeId: "n1",
    state: "ended",
    runner: "r1",
    place: "githost",
    retiredWork: "left",
    kept: [
      {
        ...kept("failed"),
        leftOut: 3,
        notes: [
          "c9r/scout can't push anything any more",
          "2 file(s) left out, or folder(s), as they couldn't be read, and go with the machine: a, b",
          "1 file(s) left out, over 90 MB each: recording.bin",
        ],
      },
    ],
    deletedWith: null,
  });
  assert.deepEqual([unread, leftOut], [2, 3]);
});

void test("what a revoked agent left where it last ran: said whatever a save was to do, and not once it was saved", () => {
  const ran = (
    retiredWork: "saved" | "later" | "left" | "gone" | null,
    was: Parameters<typeof said>[1],
    nativeId: string | null = "n1",
  ) => ({
    id: "s1",
    nativeId,
    runner: "harbor",
    state: "ended",
    place: "codespace",
    retiredWork,
    kept: was,
    deletedWith: null,
  });
  assert.equal(leftByRevoked([ran(null, null)])?.runner, "harbor");
  // A save that was still to come never does, since the revoke ended it.
  assert.equal(leftByRevoked([ran("later", null)])?.runner, "harbor");
  assert.equal(leftByRevoked([ran("saved", [kept(null)])]), null);
  assert.equal(leftByRevoked([ran("gone", null)]), null);
  // One that never came up left nothing.
  assert.equal(leftByRevoked([ran(null, null, null)]), null);
  assert.equal(leftByRevoked([]), null);
});

void test("retiring a revoked agent says it isn't pushed, and where its person gets it (githost#846)", () => {
  const left = (place: string) =>
    leftWorkOf({
      id: "s1",
      nativeId: "n1",
      runner: "r1",
      place,
      state: "ended",
      retiredWork: null,
      kept: null,
      deletedWith: null,
    });
  assert.match(
    retiringRevokedWords("scribe", left("githost"), null),
    /^scribe was revoked and can't push, so githost puts its unpushed files on this page for you to download\.$/,
  );
  assert.match(
    retiringRevokedWords("scribe", left("computer"), "laptop"),
    /stay in its folder on laptop\.$/,
  );
  assert.match(
    retiringRevokedWords("scribe", left("codespace"), null),
    /stay in its folder where it ran\.$/,
  );
  assert.doesNotMatch(retiringRevokedWords("scribe", null, null), /push/);
});

const found = (over: Partial<FoundThere> = {}): FoundThere => ({
  lookedAt: 1,
  commits: 0,
  files: 0,
  stashes: 0,
  loose: 0,
  whole: true,
  ...over,
});

void test("a deleted codespace: what went with it, counted, and what nobody could tell (githost#860)", () => {
  const went = (
    f: FoundThere | null,
    why: DeletedWith["why"] = "person",
  ): string => wentWords("scribe", { why, at: 2, found: f });
  assert.equal(
    went(found({ commits: 1, loose: 2 })),
    "The codespace scribe worked in was deleted. Anything scribe hadn't pushed there is gone. When githost last looked, that was 1 commit and 2 files in no repository.",
  );
  assert.match(
    went(found({ files: 3, stashes: 1, loose: null, whole: false })),
    /that was 3 changed files and 1 stash, and there may have been more: githost couldn't look everywhere\.$/,
  );
  // Nothing found is safe to say only where it looked everywhere.
  assert.equal(
    went(found()),
    "The codespace scribe worked in was deleted. When githost last looked, nothing scribe had there was waiting to be pushed.",
  );
  assert.match(
    went(found({ loose: null, whole: false })),
    /is gone\. githost found nothing like that, but couldn't look everywhere\.$/,
  );
  assert.match(
    went(null),
    /is gone\. githost couldn't look in scribe's folder first, so it can't say what that was\.$/,
  );
  assert.match(went(null, "unused"), /slept for longer than it's kept/);
  assert.match(went(null, "access"), /no longer has access to its repository/);
  // One it never began in had nothing of its (githost#983).
  assert.equal(
    wentUnbegunWords("scribe", { why: "person", at: 2, found: null }),
    "The codespace scribe was going to start in was deleted before scribe began there.",
  );
});

void test("once its codespace is deleted, nothing is said to be in its folder there, and what was saved first is still saved", () => {
  const after = (
    f: FoundThere | null,
    results: readonly ReturnType<typeof kept>[] | null,
  ) => {
    const s = {
      id: "s1",
      nativeId: "n1",
      state: "ended",
      runner: "r1",
      place: "codespace",
      retiredWork: "left" as const,
      kept: results,
      deletedWith: { why: "person" as const, at: 2, found: f },
    };
    assert.deepEqual(leftElsewhere([s]), []);
    assert.equal(leftByRevoked([s]), null);
    return leftWorkWords(leftWorkOf(s), "harbor", "it", true, "scribe");
  };
  const lost = after(found({ commits: 1 }), [kept("failed")]);
  assert.equal(lost?.warn, true);
  assert.doesNotMatch(lost.line, /only in its folder/);
  assert.equal(after(found(), null), null);
  assert.equal(
    after(found(), [kept(null)])?.line,
    "What it hadn't pushed is saved.",
  );
  assert.equal(
    after(null, [kept(null)])?.line,
    "What it hadn't pushed is saved.",
  );
  assert.match(after(null, null)?.line ?? "", /can't say what that was/);
});

void test("the question before Retire: what goes with githost's own machine, and that a folder elsewhere stays (githost#876)", () => {
  const retiring = (over: Partial<Parameters<typeof endingWords>[1]>) =>
    endingWords("retire", {
      window: false,
      session: "up",
      githosts: false,
      known: true,
      ...over,
    });
  assert.match(retiring({}), /aren't saved to githost, and stay there\.$/);
  assert.match(retiring({ session: "asleep" }), /and stay there\.$/);
  assert.match(retiring({ known: false, session: "none" }), /such as \.env\.$/);
  // On githost's own machine nothing stays, which goesWithMachine says.
  assert.match(retiring({ githosts: true }), /from its repositories\.$/);
  assert.match(
    retiring({ githosts: true, session: "asleep" }),
    /from its repositories\.$/,
  );
  const goes = (opens: boolean, revoked: boolean) =>
    goesWithMachine("scribe", { opens, revoked });
  assert.match(goes(true, false).lost, /deleted.*\.env/);
  assert.equal(goes(true, false).copy, null);
  assert.match(goes(false, false).copy ?? "", /start scribe again/);
  assert.match(goes(false, true).copy ?? "", /restore scribe and start it/);
});

void test("which files weren't saved, from the runner's notes, where the reader may read their names (githost#237)", () => {
  const k = {
    leftOut: 1,
    notes: [
      "githost's main is at a373460, which this folder's clone doesn't have",
      "1 file(s) left out, over 90 MB each: recording.bin",
    ],
  };
  assert.equal(
    leftOutWords(k, "laptop", true),
    "1 file couldn't be saved, and is only in its folder on laptop. Over 90 MB each: recording.bin",
  );
  assert.equal(
    leftOutWords(k, null, false),
    "1 file couldn't be saved, and is only in its folder",
  );
  assert.equal(
    leftOutWords(
      {
        leftOut: 2,
        notes: ["2 file(s) left out, or folder(s), as they couldn't be read"],
      },
      "laptop",
      true,
    ),
    "2 files couldn't be saved, and are only in its folder on laptop. They couldn't be read",
  );
  // githost's own machine, whose saved folder has no more of them than the branch does (githost/githost#985).
  assert.equal(
    leftOutWords(
      {
        leftOut: 1,
        notes: [
          "1 file(s) left out, or folder(s), as they couldn't be read, and go with the machine: key.pem",
        ],
      },
      null,
      true,
    ),
    "1 file couldn't be saved. It couldn't be read, and goes with the machine: key.pem",
  );
  assert.equal(leftOutWords({ notes: k.notes }, "laptop", true), null);
});

// Stopped asleep, no machine is started only to end it, so nobody looked in its folder (githost/githost#1042).
void test("stopped asleep on githost's own machine: its page says the folder is still there, until it starts again or is retired", () => {
  const ended = {
    id: "s2",
    nativeId: "n2",
    state: "ended",
    runner: "r2",
    place: "githost",
    retiredWork: null,
    kept: null,
    deletedWith: null,
  };
  const words = (d: Parameters<typeof leftWorkOf>[0], retired = false) =>
    leftWorkWords(leftWorkOf(d), null, "it", retired, "scribe");
  assert.deepEqual(words(ended), {
    line: "Anything scribe hadn't pushed is still in its folder on githost's own machine, for when scribe starts there again. If scribe is retired, that's saved to githost.",
    more: null,
    warn: false,
  });
  assert.equal(words(ended, true), null);
  // An end that said what it kept, one that never ran, and one anywhere else.
  assert.equal(words({ ...ended, kept: [] }), null);
  assert.equal(words({ ...ended, nativeId: null }), null);
  assert.equal(words({ ...ended, place: "codespace" }), null);

  const left = (...sessions: Parameters<typeof leftElsewhere>[0]) =>
    leftElsewhere(sessions).map((w) => w.session);
  assert.deepEqual(left(ended), ["s2"]);
  assert.deepEqual(
    left({ ...ended, id: "s3", runner: "r3", state: "starting" }, ended),
    [],
  );
  // A start that ended before it ran changes nothing.
  assert.deepEqual(left({ ...ended, id: "s3", nativeId: null }, ended), ["s2"]);
});

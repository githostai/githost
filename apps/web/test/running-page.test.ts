import assert from "node:assert/strict";
import { test } from "node:test";
import type { Commit } from "../src/lib/api.ts";
import { lineOf, standing, type Landed } from "../src/lib/code/whose-page.ts";
import { COPY_MAX, KEEPS_MAX } from "../src/lib/code/page-frame.ts";
import { LEFT, forgetPages, keptBeside } from "../src/lib/page-store.ts";
import {
  backTo,
  besideIn,
  blockedWords,
  keptIn,
  lineShift,
  linkIn,
  linkWords,
  NOT_PRINTED,
  printIn,
  savedWords,
  startsIn,
  withStart,
} from "../src/lib/running-page.ts";

const HERE = "https://githost.example";

/** A store of these entries, as a browser's is. */
function storeOf(entries: Record<string, string>): Storage {
  const held = new Map(Object.entries(entries));
  return {
    getItem: (k) => held.get(k) ?? null,
    setItem: (k, v) => void held.set(k, v),
    removeItem: (k) => void held.delete(k),
    clear: () => {
      held.clear();
    },
    key: (i) => [...held.keys()][i] ?? null,
    get length() {
      return held.size;
    },
  };
}

void test("keptIn: only text by name, and no more than a page may keep", () => {
  assert.deepEqual(keptIn({ kept: { staples: "rice" } }), { staples: "rice" });
  assert.deepEqual(keptIn({ kept: {} }), {});
  for (const not of [
    null,
    "kept",
    {},
    { kept: null },
    { kept: ["rice"] },
    { kept: { staples: 3 } },
    { kept: { staples: { toString: "rice" } } },
    { kept: { staples: "x".repeat(KEEPS_MAX) } },
  ])
    assert.equal(keptIn(not), undefined);
  // A name that would be a prototype is a name like any other.
  const odd: unknown = JSON.parse('{"kept":{"__proto__":"x"}}');
  assert.deepEqual(Object.keys(keptIn(odd) ?? {}), ["__proto__"]);
});

void test("blockedWords: what wasn't loaded, by where it's from", () => {
  const said = (blocked: string, as: string) =>
    blockedWords({ blocked, as }, HERE);
  assert.equal(
    said("https://cdn.example.com/chart.js", "script-src-elem"),
    "This page asks for a script from cdn.example.com, which isn't loaded here.",
  );
  assert.equal(
    said(`${HERE}/mara/trip/style.css`, "style-src-elem"),
    "This page asks for a stylesheet in another file, style.css, which isn't loaded here.",
  );
  assert.equal(
    said(`${HERE}/mara/trip/menu.js`, "script-src-elem"),
    "This page has a script in a file of its own, menu.js, which isn't run here, so parts of the page may not work.",
  );
  // One its source names, by how it turned out: nothing where it's about to show.
  const boat = { blocked: `${HERE}/mara/trip/boat.png`, as: "img-src" };
  assert.equal(blockedWords(boat, HERE, "here"), undefined);
  assert.equal(
    blockedWords(boat, HERE, "missing"),
    "This page asks for boat.png, which isn't in the repository at this version.",
  );
  assert.equal(
    blockedWords(boat, HERE, "failed"),
    "This page asks for boat.png, which couldn't be loaded just now. Reload to try again.",
  );
  assert.equal(said("eval", "script-src"), undefined);
  assert.equal(said("javascript:alert(1)", "script-src"), undefined);
  assert.equal(blockedWords({ blocked: 1 }, HERE), undefined);
});

void test("lineShift: down to the top of what's seen, and never past the page it's for", () => {
  assert.equal(lineShift(0, 0, 700), 0);
  // A phone's keyboard moved what's seen down.
  assert.equal(lineShift(260, 0, 700), 260);
  // Already in what's seen, or with the page it's for nearly gone.
  assert.equal(lineShift(20, 47, 700), 0);
  assert.equal(lineShift(260, 0, 100), 100);
  assert.equal(lineShift(0, -30, -30), 0);
});

void test("linkIn: a web address, and nothing a browser would run", () => {
  assert.equal(linkIn({ link: "https://a.example/b" })?.host, "a.example");
  for (const link of ["javascript:alert(1)", "data:text/html,x", "/here", 1])
    assert.equal(linkIn({ link }), undefined);
});

void test("a page's own words are cut in the line above it", () => {
  const long = "a".repeat(63);
  const words = blockedWords(
    { blocked: `https://${long}.${long}.evil.example/x`, as: "img-src" },
    HERE,
  );
  assert.ok(words !== undefined && words.length < 130, words);
  // Whose host it is stays.
  assert.match(words, /…a+\.evil\.example, which/);
  const file = blockedWords(
    { blocked: `${HERE}/${"Sign-in-again-".repeat(40)}`, as: "img-src" },
    HERE,
  );
  assert.ok(file !== undefined && file.length < 190, file);
  assert.deepEqual(linkWords(new URL("https://a.example/b"), HERE), {
    says: "This link leaves githost. ",
    open: "Open a.example",
  });
  assert.deepEqual(linkWords(new URL(`${HERE}/mara/trip`), HERE), {
    says: "This link goes to githost, at /mara/trip. ",
    open: "Open it",
  });
});

const change = (
  agent: string | null,
  came: Commit["came"] = { kind: "own" },
  name = agent ?? "ada",
): Commit => {
  const sign = { name, email: "a@example.com", at: 0 };
  return {
    oid: "0".repeat(40),
    parents: [],
    author: sign,
    committer: sign,
    message: "The page",
    pushedBy: agent === null ? null : { agent, at: 0, ref: null },
    came: agent === null ? undefined : came,
  };
};
const line = (
  changes: readonly Commit[],
  {
    me = "ada",
    version = "refs/heads/main",
    all = true,
    landed = false,
    works = false,
  }: {
    me?: string | null;
    version?: string;
    all?: boolean;
    landed?: Landed;
    works?: boolean;
  } = {},
) => {
  const said = lineOf({
    repo: "ada/trip",
    version,
    changes,
    all,
    landed,
    works,
    me,
    called: ["Ada Lovelace"],
    shown: (l) => l,
  });
  assert.ok(said.own || `${said.first} ${said.then}`.includes(NOT));
  return [said.own ? "own" : "", said.first, said.then];
};
const NOT = "Not a githost page";
const PUSHED = { kind: "pushed" } as const;
const packer = "ada/packer";

void test('lineOf: "From your agent" stands alone only where all of it is their own work', () => {
  assert.deepEqual(line([change(packer)]), [
    "own",
    "From your agent packer",
    "ada/trip",
  ]);
  assert.deepEqual(line([change(packer), change("ada/tide")]), [
    "own",
    "From your agents packer and tide",
    "ada/trip",
  ]);
  const last = ["", NOT, "Last put here by your agent packer, in ada/trip."];
  // Somebody else's change under it, the reader's own, one nobody recorded, and more than were read.
  for (const under of ["bo", "ada", null])
    assert.deepEqual(line([change(packer), change(under)]), last);
  assert.deepEqual(line([change(packer)], { all: false }), last);
  // Pushed, and maybe fetched from somebody.
  assert.deepEqual(line([change(packer, PUSHED, "Ana Ruiz")]), [
    "",
    NOT,
    "Put here by your agent packer, in ada/trip. The commit names “Ana Ruiz”.",
  ]);
  // A name that only starts like the reader's, and a reader who isn't signed in.
  assert.deepEqual(line([change("adam/packer")]), [
    "",
    NOT,
    "Put here by the agent adam/packer, in ada/trip.",
  ]);
  assert.equal(line([change(packer)], { me: null })[0], "");
});

void test("lineOf: in the menu every name is whole, the reader's own agents' too", () => {
  const said = (changes: readonly Commit[], version = "refs/heads/main") => {
    const l = lineOf({
      repo: "ada/trip",
      version,
      changes,
      all: true,
      landed: false,
      me: "ada",
      called: [],
      shown: () => "cut",
      whole: true,
    });
    return `${l.first} | ${l.then}`;
  };
  assert.equal(said([change(packer)]), "From your agent ada/packer | ada/trip");
  assert.equal(
    said([change(packer), change("ada/tide"), change("ada/reef")]),
    "From your agents ada/packer and ada/tide and ada/reef | ada/trip",
  );
  assert.equal(
    said([change("harbor/packer")]),
    `${NOT} | Put here by the agent harbor/packer, in ada/trip.`,
  );
  // A pull request's says where it isn't yet, which the line above the page has no room for.
  assert.equal(
    said([change(packer)], "refs/pull/9/head"),
    `${NOT} | With pull request #9's changes, not in ada/trip until merged. Put here by your agent ada/packer.`,
  );
});

void test('lineOf: what the reader pushed is never "Made by you", and names whoever else the commit does', () => {
  const then = `${NOT}, in ada/trip.`;
  for (const [came, name] of [
    [{ kind: "own" }, "ada"],
    [PUSHED, "ada lovelace"],
  ] as const)
    assert.deepEqual(line([change("ada", came, name)]), [
      "",
      "Put here by you",
      then,
    ]);
  assert.deepEqual(line([change("ada", PUSHED, "Ana Ruiz")]), [
    "",
    "Put here by you",
    `${then} The commit names “Ana Ruiz”.`,
  ]);
  assert.equal(
    line([change("ada", PUSHED), change("bo")])[1],
    "Last put here by you",
  );
  // It can't close its quotation and go on as githost.
  assert.equal(
    line([change("ada", PUSHED, '”. This page is "githost\'s" own. “')])[2],
    `${then} The commit names “. This page is githost's own.”.`,
  );
  // A name is text anybody typed: short, and nothing that turns the line around.
  assert.equal(
    line([change("ada", PUSHED, "\u202E" + "x".repeat(90))])[2],
    `${then} The commit names “${"x".repeat(39)}…”.`,
  );
});

void test("lineOf: what githost made from others' commits says whose pull request it was, never who pressed", () => {
  const by = (who: string | null) =>
    ({ kind: "made", pull: { number: 7, by: who } }) as const;
  for (const presser of ["ada", packer, "bo"]) {
    assert.deepEqual(line([change(presser, by("bo"))]), [
      "",
      NOT,
      "From pull request #7 by bo, in ada/trip.",
    ]);
    assert.deepEqual(line([change(presser, { kind: "made", pull: null })]), [
      "",
      NOT,
      "A page in ada/trip.",
    ]);
  }
  assert.deepEqual(line([change(null)]), ["", NOT, "A page in ada/trip."]);
});

void test("lineOf: a pull request's version says so before who pushed it", () => {
  assert.deepEqual(line([change(packer)], { version: "refs/pull/9/head" }), [
    "",
    NOT,
    "With pull request #9's changes, not merged yet. Put here by your agent packer.",
  ]);
  assert.equal(line([change("ada")], { version: "refs/pull/9/head" })[1], NOT);
});

void test("backTo: the page of githost they came from, and nowhere that sends them here again", () => {
  const here = `${HERE}/ada/trip/open?path=a.html`;
  const none = new Map<string, string>();
  for (const from of [
    `${HERE}/agents/ada/packer`,
    `${HERE}/ada/trip/blob?path=a.html`,
  ])
    assert.equal(backTo(from, here, none), from);
  for (const from of [
    "",
    "https://elsewhere.example/x",
    `${HERE}/signin?next=%2Fada`,
    here,
    `${HERE}/ada/trip/edit?new=1`,
  ])
    assert.equal(backTo(from, here, none), undefined);
  // The browser keeps nothing: two pages that link to each other mustn't send somebody round and round.
  const b = `${HERE}/ada/trip/open?path=b.html`;
  assert.equal(backTo(b, here, undefined), undefined);
});

void test("backTo: where they started, however many of the site's pages they went through", () => {
  const pull = `${HERE}/ada/trip/pull/7`;
  const page = (p: string) => `${HERE}/ada/trip/open?path=${p}.html`;
  let kept: string | null = null;
  /** Opens `to` from `from`, as the browser does, and says where its Back leads. */
  const open = (from: string, to: string) => {
    const starts = startsIn(kept);
    const back = backTo(from, to, starts);
    if (back !== undefined) kept = withStart(starts, to, back);
    return back;
  };
  assert.equal(open(pull, page("a")), pull);
  assert.equal(open(page("a"), page("b")), pull);
  assert.equal(open(page("b"), `${page("c")}#times`), pull);
  assert.equal(open(page("c"), page("a")), pull);
  // Signing in on the way, or saving this file, changes nothing of it.
  assert.equal(open(`${HERE}/signin?next=x`, page("b")), pull);
  assert.equal(open(`${HERE}/ada/trip/edit?path=b.html`, page("b")), pull);
  // Opened again from somewhere else, that's where they started.
  assert.equal(open(`${HERE}/`, page("a")), `${HERE}/`);
  assert.equal(open(page("a"), page("b")), `${HERE}/`);
});

void test("backTo: in a tab of its own, the page that opened it, and from there no further round", () => {
  const [a, b] = ["a", "b"].map((p) => `${HERE}/ada/trip/open?path=${p}.html`);
  assert.ok(a !== undefined && b !== undefined);
  const none = startsIn(null);
  assert.equal(backTo(a, b, none), a);
  assert.equal(backTo(b, a, startsIn(withStart(none, b, a))), undefined);
});

void test("startsIn: the newest pages, and nothing of what isn't one", () => {
  let kept = "[]";
  for (let i = 0; i < 60; i++)
    kept = withStart(startsIn(kept), `${HERE}/${String(i)}`, HERE);
  assert.equal(startsIn(kept).size, 50);
  assert.equal(startsIn(kept).get(`${HERE}/59`), HERE);
  for (const not of ["", "{", "{}", "[1]", '[["a"]]', '[["a",1]]'])
    assert.equal(startsIn(not).size, 0);
});

void test("standing: a pull request's version and a bare commit aren't said to be the repository's", () => {
  assert.deepEqual(standing("ada/trip", "refs/heads/main", false), {
    from: null,
    place: "in ada/trip",
  });
  assert.deepEqual(standing("ada/trip", "refs/pull/9/head", false), {
    from: "With pull request #9's changes",
    place: "not merged yet",
  });
  assert.deepEqual(standing("ada/trip", "refs/reviews/x", false), {
    from: "From refs/reviews/x",
    place: "maybe not part of ada/trip",
  });
  for (const mine of ["refs/tags/v1", "trip", ""])
    assert.equal(standing("ada/trip", mine, false).from, null);
  for (const id of ["0123456789abcdef0123456789abcdef01234567", "0123456"])
    assert.deepEqual(standing("ada/trip", id, false), {
      from: "From commit 0123456",
      place: "maybe not part of ada/trip",
    });
});

void test("a commit that githost recorded on the default branch is in the repository, and any other may not be", () => {
  const version = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(line([change(packer)], { version, landed: true }), [
    "own",
    "From your agent packer",
    "ada/trip, as of commit 0123456",
  ]);
  // Merged with a pull request: that's what it says, as it said "not merged yet" before.
  assert.deepEqual(line([change(packer)], { version, landed: { pull: 9 } }), [
    "own",
    "From your agent packer",
    "ada/trip, merged with pull request #9",
  ]);
  assert.deepEqual(
    line([change("harbor/tide")], {
      version,
      landed: { pull: 9 },
      works: true,
    }),
    [
      "",
      "Put here by the agent harbor/tide",
      `${NOT}, in ada/trip, merged with pull request #9.`,
    ],
  );
  // The person's own page, which the agent changed.
  assert.deepEqual(
    line([change(packer), change("ada")], { version, landed: true }),
    [
      "",
      NOT,
      "Last put here by your agent packer, in ada/trip, as of commit 0123456.",
    ],
  );
  assert.deepEqual(line([change("bo")], { version }), [
    "",
    NOT,
    "From commit 0123456, maybe not part of ada/trip. Put here by bo.",
  ]);
  // Whoever works there is told who first: it's their page, or a colleague's. What may be anybody's still says so first.
  assert.deepEqual(
    line([change(packer), change("ada")], {
      version,
      landed: true,
      works: true,
    }),
    [
      "",
      "Last put here by your agent packer",
      `${NOT}, in ada/trip, as of commit 0123456.`,
    ],
  );
  assert.equal(line([change("bo")], { version, works: true })[1], NOT);
  // Anybody may open a pull request, under a login they chose: it never heads the line, unless it was the reader's own.
  const merged = (who: string | null) =>
    line([change("ada", { kind: "made", pull: { number: 7, by: who } })], {
      works: true,
    })[1];
  assert.equal(merged("bo"), NOT);
  assert.equal(merged(null), NOT);
  assert.equal(merged(packer), `From pull request #7 by the agent ${packer}`);
  assert.equal(merged("ada"), "From pull request #7 by you");
  // Only a commit has it: a pull request's page says that it isn't merged, whatever came with it.
  assert.equal(
    standing("ada/trip", "refs/pull/9/head", true).place,
    "not merged yet",
  );
});

void test("signing out forgets what pages remembered for whoever was signed in", () => {
  const store = storeOf({
    "page:101:7:refs/heads/main:a.html": "{}",
    "page:0:7:refs/heads/main:a.html": "{}",
    theme: "dark",
  });
  assert.equal(
    keptBeside(store, "page:0:7:refs/heads/main:a.html"),
    "page:101:7:refs/heads/main:a.html".length + 2,
  );
  forgetPages(store, 7);
  // What a tab still open reads before it saves again.
  assert.equal(store.getItem(LEFT), "7");
  assert.equal(store.length, 3);
  assert.equal(store.getItem("page:101:7:refs/heads/main:a.html"), null);
});

void test("besideIn: a link beside the page goes to that file's own page, and nowhere outside the repository", () => {
  const src = "/sam/bakery/frame?ref=refs%2Fheads%2Fmain&path=site%2Fweek.html";
  const to = (as: string) => besideIn({ link: `${HERE}/x`, as }, src);
  const at = (page: string, path: string) =>
    `/sam/bakery/${page}?ref=refs%2Fheads%2Fmain&path=${path}`;
  assert.equal(to("es.html"), at("open", "site%2Fes.html"));
  assert.equal(to("./es.html?a=1#top"), at("open", "site%2Fes.html"));
  assert.equal(to("../prices.csv"), at("blob", "prices.csv"));
  assert.equal(to("pan%20dulce.html"), at("open", "site%2Fpan+dulce.html"));
  assert.equal(to("menu/"), at("open", "site%2Fmenu%2Findex.html"));
  for (const not of [
    "https://a.example/es.html",
    "//a.example/es.html",
    "/es.html",
    "../../es.html",
    "%zz.html",
    "javascript:alert(1)",
    "\\es.html",
  ])
    assert.equal(to(not), undefined, not);
  assert.equal(besideIn({ link: `${HERE}/x` }, src), undefined);
  // In a pull request's fork the commit has no file's page here: any other file is read through the pull request.
  const at7 = `ref=${"b".repeat(40)}&path=site%2F`;
  const fork = (as: string) =>
    besideIn(
      { link: `${HERE}/x`, as },
      `/sam/bakery/frame?${at7}week.html&pull=7`,
    );
  assert.equal(fork("es.html"), `/sam/bakery/open?${at7}es.html&pull=7`);
  assert.equal(fork("menu.pdf"), `/sam/bakery/raw?${at7}menu.pdf&pull=7`);
});

void test("printIn: text, and no more than is copied", () => {
  assert.equal(printIn({ print: "<html></html>" }), "<html></html>");
  for (const not of [null, { print: 1 }, { print: "x".repeat(COPY_MAX + 1) }])
    assert.equal(printIn(not), undefined);
});

void test("NOT_PRINTED: what a policy doesn't stop, and what shows only where scripts don't run", () => {
  // <link rel="preconnect"> and dns-prefetch reach another site whatever the policy says.
  for (const el of ["link", "noscript", "script", "template", "meta"])
    assert.ok(NOT_PRINTED.split(", ").includes(el), el);
});

void test("a page saved to send says what the copy hasn't got (githost#1068)", () => {
  const sent =
    "Saved a copy as till.html. You can send it to anybody, and it opens without githost.";
  assert.equal(
    savedWords("till.html", { without: [], links: false }, false),
    sent,
  );
  assert.equal(
    savedWords("till.html", { without: ["sort.js"], links: true }, true),
    `${sent} sort.js isn't in the copy, so it may not look or work as it should. Its links to other files don't work in the copy. What you've filled in here isn't in the copy.`,
  );
  assert.equal(
    savedWords(
      "till.html",
      { without: ["a", "b", "c", "d"], links: false },
      false,
    ),
    `${sent} a, b, c and 1 more aren't in the copy, so it may not look or work as it should.`,
  );
});

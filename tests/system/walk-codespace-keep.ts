// A walk, not a test: a person's own codespace keeps its work once their access to its repository ends
// (program#474). The person makes one on an organization's repository and works in it: the organization's
// repository, one of their own, and one they may only read, each with work never pushed. It sleeps. They're
// taken out of the organization, and githost wakes it from its saved disk to keep that work: githostd pushes
// each clone it can to a branch under ended/ and says what became of each, and the codespace sleeps again.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-codespace-keep.ts      (Linux, away.ts)
//
// With `--refused`, the organization forbids new ended/ branches: its own work can't be saved, the person and
// the organization's owner are told, and the codespace is still there.
//
// With `--large`, the organization's repository has more unpushed than one push takes, and a file too large for
// any (githost#904): it's saved in several, but for the one file, which the person hears of by name.
//
// With `--unused`, the person stays, and nobody uses the codespace: it's kept no time at all, so before githost deletes it
// it wakes once to send that work, and a file in no repository, to downloads (githost#925). The person hears of them,
// and gets the commit back from the ZIP. With `--pictures <dir>` too, what their codespaces page shows of them.
//
// Starts its own serve with agents' containers on. Prints what each step answered, and FAILED for each
// thing that isn't so; exits 1 if any.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { savedPictures } from "./saved-pictures.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
/** `--refused`: the organization forbids new ended/ branches, so the codespace's own work can't be saved. */
const REFUSED = process.argv.includes("--refused");
/** `--large`: more than one push takes, and a file too large for any. */
const LARGE = process.argv.includes("--large");
/** `--unused`: nobody uses it, so its work goes to downloads as it's deleted. */
const UNUSED = process.argv.includes("--unused");
/** The organization's clone, inside the container. */
const VAULT = "/workspaces/vault";
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ada";
const OWNER = "bob";
const PERSON = "cal";
const ORG = "acme";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;

const idp = await claimIdp(BASE, [ADMIN, OWNER, PERSON]);
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ADMIN_CLAIM: CODE,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
// Everything the serve said, for a walk that fails: a boot that never reaches Docker says why only here.
const said: string[] = [];
/** What githostd said in the keep's container, followed while it runs. */
const githostd: string[] = [];
/** Whose notices a walk shows at its end, once they're made. */
const readers: (readonly [string, string])[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (process.env.SYSTEM_LOG === "1" || l.includes("[agent-containers]"))
    console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready)
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");

const step = (what: string, v: unknown): void => {
  console.log(
    `\n## ${what}\n${typeof v === "string" ? v : JSON.stringify(v, null, 2).slice(0, 2000)}`,
  );
};

const failures: string[] = [];
const fail = (why: string): void => {
  failures.push(why);
  console.log("FAILED: " + why);
};

/** A field of what an answer said, typed as nothing in particular. */
function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

async function call(
  credential: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + credential,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    // Not JSON: kept as text.
  }
  return { status: res.status, body: parsed };
}

/** A call that must succeed: its answer. */
async function did(
  credential: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const r = await call(credential, method, path, body);
  if (r.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 400)}`,
    );
  return r.body;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Until `get` answers something `done` takes, or `minutes` pass: the last answer either way. */
async function until<T>(
  what: string,
  minutes: number,
  get: () => Promise<T>,
  done: (v: T) => boolean,
): Promise<{ readonly ok: boolean; readonly last: T }> {
  const end = Date.now() + minutes * 60_000;
  let last = await get();
  while (!done(last)) {
    if (Date.now() > end) {
      fail(
        `${what} within ${String(minutes)} minutes; last: ${JSON.stringify(last).slice(0, 600)}`,
      );
      return { ok: false, last };
    }
    await sleep(3_000);
    last = await get();
  }
  return { ok: true, last };
}

/** githostd's answer to the keep, from its record on the disk the keep saved (no credential is in it). */
const keepRecord = (): string => {
  const disk = execFileSync(
    "docker",
    ["images", "--format", "{{.Repository}}:{{.Tag}}", "githost-ac-disk"],
    { encoding: "utf8" },
  )
    .split("\n")
    .find((l) => l !== "");
  if (disk === undefined) return "";
  const records = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "cat",
      disk,
      "/home/agent/.githost-runner/records.jsonl", // paths-ok: inside the container
    ],
    { encoding: "utf8" },
  );
  return (
    records.stdout
      .split("\n")
      .filter((l) => l.includes('"kind":"keep"'))
      .at(-1) ?? records.stderr
  );
};

/** The agents' containers up now. */
const containers = (): readonly string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((id) => id !== "");

/**
 * Waits while the container is paused, and says so. scripts/agent-container-host.ts saves its disk with
 * `docker commit`, which pauses it for as long as that takes, and nothing can exec into it meanwhile.
 * Never unpaused from here: that would cut into the save. One that stays paused fails the walk.
 */
const unpaused = (id: string): void => {
  const paused = (): boolean =>
    execFileSync("docker", ["inspect", "-f", "{{.State.Paused}}", id], {
      encoding: "utf8",
    }).trim() === "true";
  if (!paused()) return;
  const since = Date.now();
  while (paused()) {
    if (Date.now() - since > 60_000)
      throw new Error(`container ${id} has been paused for a minute`);
    execFileSync("sleep", ["0.2"]);
  }
  console.log(
    `## the container was paused for ${String(Date.now() - since)} ms, as its disk was saved`,
  );
};

/** A shell command in the codespace, as its person, in their home folder. */
const inside = (id: string, command: string): string => {
  unpaused(id);
  return execFileSync(
    "docker",
    ["exec", id, "sh", "-c", `cd "$HOME" && ${command}`],
    { encoding: "utf8" },
  );
};

/** The person's ended/ branches in `repo`, as `credential` reads them. */
async function ended(
  credential: string,
  repo: string,
): Promise<readonly string[]> {
  const r = await call(
    credential,
    "GET",
    `/api/v3/repos/${repo}/git/matching-refs/heads/ended/${PERSON}`,
  );
  return Array.isArray(r.body)
    ? r.body.map((x: unknown) => String(field(x, "ref")))
    : [];
}

/** The person leaves the organization, so the codespace wakes to push what they hadn't, and sleeps again. */
async function accessEnds(
  name: string,
  adminToken: string,
  bob: string,
  cal: string,
  large: readonly string[],
  blobs: readonly string[],
): Promise<void> {
  // The person leaves the organization: their access to the codespace's repository ends at once.
  const left = Date.now();
  await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${PERSON}`);
  // The keep's container is gone once it stops, so what githostd says is followed while it runs.
  const woke = await until(
    "the codespace didn't wake for its keep",
    5,
    async () => containers(),
    (ids) => ids.length > 0,
  );
  for (const id of woke.last) {
    const follow = spawn("docker", ["logs", "-f", id]);
    for (const out of [follow.stdout, follow.stderr])
      createInterface({ input: out }).on("line", (l) => githostd.push(l));
  }
  const saved: readonly string[] = REFUSED
    ? []
    : (
        await until(
          "the organization's repository got no ended/ branch",
          6,
          () => ended(bob, `${ORG}/vault`),
          (refs) => refs.length > 0,
        )
      ).last;
  if (!REFUSED)
    step(
      `kept ${String(Math.round((Date.now() - left) / 1000))} s after access ended: ${ORG}/vault`,
      saved,
    );
  const notes = await until(
    "the person's own repository got no ended/ branch",
    5,
    () => ended(cal, `${PERSON}/notes`),
    (refs) => refs.length > 0,
  );
  step(`${PERSON}/notes`, notes.last);
  if (notes.last.length > 1)
    fail(
      `the clean clone of ${PERSON}/notes was pushed too: ${notes.last.join(", ")}`,
    );
  const pub = await ended(adminToken, `${ADMIN}/pub`);
  if (pub.length > 0)
    fail(`a repository the person only reads got a branch: ${pub.join(", ")}`);
  const [ref] = saved;
  if (ref !== undefined && !ref.startsWith(`refs/heads/ended/${PERSON}/`))
    fail(`the branch isn't the person's: ${ref}`);

  // The codespace sleeps again once githost has the answer: until then a branch may have only some of its parts.
  await until(
    "the codespace didn't sleep again after its keep",
    10,
    async () => containers().length,
    (n) => n === 0,
  );

  // What was saved is the work, whole: the commit and the file never committed.
  if (ref !== undefined) {
    const tree = await did(
      bob,
      "GET",
      `/api/v3/repos/${ORG}/vault/contents/draft.md?ref=${encodeURIComponent(ref.replace("refs/heads/", ""))}`,
    );
    if (field(tree, "name") !== "draft.md")
      fail(
        `the saved branch has no draft.md: ${JSON.stringify(tree).slice(0, 300)}`,
      );
  }
  if (LARGE && ref !== undefined) {
    const branch = encodeURIComponent(ref.replace("refs/heads/", ""));
    const tree = await did(
      bob,
      "GET",
      `/api/v3/repos/${ORG}/vault/git/trees/${branch}`,
    );
    const files = field(tree, "tree");
    const has = new Map(
      (Array.isArray(files) ? files : []).map((f: unknown) => [
        field(f, "path"),
        field(f, "sha"),
      ]),
    );
    for (const [i, f] of large.entries())
      if (has.get(f) !== blobs[i]) fail(`${f} isn't saved as it was`);
    if (has.has("whole.bin"))
      fail("a file larger than a push takes was saved, so nothing is left out");
    const log = await did(
      bob,
      "GET",
      `/api/v3/repos/${ORG}/vault/commits?sha=${branch}`,
    );
    const titles = (Array.isArray(log) ? log : []).map(
      (c: unknown) => String(field(c, "commit", "message")).split("\n")[0],
    );
    step("the saved branch", titles);
    if (!titles.some((t) => t?.startsWith("Part ") === true))
      fail("160 MB went without a part before the last");
    if (saved.length > 1) fail(`more than one branch: ${saved.join(", ")}`);
  }
  const [notesRef] = notes.last;
  if (notesRef !== undefined) {
    const draft = await call(
      cal,
      "GET",
      `/api/v3/repos/${PERSON}/notes/contents/draft.md?ref=${encodeURIComponent(notesRef.replace("refs/heads/", ""))}`,
    );
    if (draft.status !== 200)
      fail(
        `the notes branch hasn't the uncommitted draft.md: ${String(draft.status)}`,
      );
  }

  // The person is told once.
  step(
    "the codespace after its keep",
    await call(cal, "GET", `/api/v3/user/codespaces/${name}`),
  );
  // What githostd answered: the codespace's own repository's clone, in /workspaces, kept and marked its own.
  const record = keepRecord();
  step("githostd's answer", record);
  const answer: unknown = JSON.parse(record === "" ? "{}" : record);
  const clones: unknown = Reflect.get(
    Object(Reflect.get(Object(answer), "result")),
    "clones",
  );
  const list: readonly unknown[] = Array.isArray(clones) ? clones : [];
  const at = (path: string, key: string): unknown =>
    Reflect.get(
      Object(list.find((c) => Reflect.get(Object(c), "path") === path)),
      key,
    );
  if (
    at("/workspaces/vault", "own") !== true ||
    at("/workspaces/vault", REFUSED ? "failed" : "kept") === undefined
  )
    fail(
      `the codespace's own repository's clone isn't ${REFUSED ? "refused" : "kept"} as its own: ${record}`,
    );
  if (REFUSED && (await ended(bob, `${ORG}/vault`)).length > 0)
    fail("the organization's rule didn't hold the ended/ branch");
  const other = "/home/agent/notes"; // paths-ok: inside the container
  if (at(other, "own") !== undefined)
    fail("a clone of another repository says it's the codespace's own");

  // The person is told what was saved: an Account notice, delivered by their Account's queue.
  const told = await until(
    "the person wasn't told the codespace's work was saved",
    2,
    async () =>
      JSON.stringify(await call(cal, "GET", "/api/v3/user/notices?all=true")),
    // Its display name may carry a suffix (vault-1) where another of the name was made before.
    (v) => /your codespace vault\S* ended/.test(v),
  );
  // The notice's key isn't in the API, so its words: what was saved, where, and what couldn't be.
  const words = REFUSED
    ? [
        "what you hadn't pushed couldn't be saved to acme/vault yet",
        "githost tries again each day until the codespace is deleted",
      ]
    : [
        "What you hadn't pushed was saved at ended/cal/vault-",
        "in cal/notes and acme/vault",
        "Work you hadn't pushed in ada/pub couldn't be saved",
        ...(LARGE ? ["too large to save", "whole.bin"] : []),
      ];
  for (const w of words)
    if (!told.last.includes(w))
      fail(
        `the person's notice doesn't say "${w}": ${told.last.slice(0, 600)}`,
      );

  // The repository's owner hears where its own work was saved, or that it couldn't be and what they can do.
  const about = "cal's access to acme/vault ended";
  const heard = async (): Promise<string> =>
    JSON.stringify(await call(bob, "GET", "/api/v3/user/notices?all=true"));
  if (REFUSED) {
    const owner = await until(
      "the organization's owner wasn't told its work couldn't be saved",
      2,
      heard,
      (v) => v.includes(about),
    );
    for (const w of ["Letting the push through", "giving cal access again"])
      if (!owner.last.includes(w))
        fail(
          `the owner's notice doesn't say "${w}": ${owner.last.slice(0, 600)}`,
        );
    // The disk is all that has the work now: it's still there to come back to.
    const still = await call(cal, "GET", `/api/v3/user/codespaces/${name}`);
    if (still.status !== 200)
      fail(`the codespace is gone with its work: ${String(still.status)}`);
  } else
    await until(
      "the organization's owner wasn't told where its work was saved",
      2,
      heard,
      (v) => v.includes(about) && v.includes("was saved to it at ended/cal/"),
    );
}

/**
 * Kept no time at all, the codespace wakes once by itself, sends what only it has, and is deleted. Its person hears of
 * it, and each ZIP on their codespaces page has their work, and nothing of their sign-in.
 */
async function unused(
  name: string,
  cal: string,
  session: string,
): Promise<void> {
  const gone = await until(
    "the codespace wasn't deleted once its work was saved",
    12,
    () => call(cal, "GET", `/api/v3/user/codespaces/${name}`),
    (r) => r.status === 404,
  );
  if (!gone.ok) return;
  const notices = JSON.stringify(
    await call(cal, "GET", "/api/v3/user/notices?all=true"),
  );
  for (const w of [
    "you left 1 commit and 1 file in acme/vault",
    "you left 1 file in cal/notes",
    "you left 1 commit and 1 file in ada/pub",
    "and 1 more",
  ])
    if (!notices.includes(w))
      fail(`the notice doesn't say "${w}": ${notices.slice(0, 900)}`);
  const get = async (path: string): Promise<Response> =>
    await fetch(BASE + path, {
      headers: { Cookie: `githost_session=${session}` },
    });
  const page = await (await get("/codespaces")).text();
  const links = [
    ...new Set(page.match(/\/codespaces\/downloads\?of=\d+/g) ?? []),
  ];
  if (links.length !== 4)
    fail(`the page links ${String(links.length)} downloads, not 4`);
  const dir = mkdtempSync(join(tmpdir(), "unused-"));
  const seen: string[] = [];
  for (const [i, link] of links.entries()) {
    // Nobody signed out gets one.
    const out = await fetch(BASE + link, { redirect: "manual" });
    if (out.status === 200) fail(`${link} opens signed out`);
    const zip = await get(link);
    const at = join(dir, String(i));
    writeFileSync(at + ".zip", new Uint8Array(await zip.arrayBuffer()));
    const unzip = spawnSync("unzip", ["-o", "-q", at + ".zip", "-d", at], {
      encoding: "utf8",
    });
    if (unzip.status !== 0) fail(`${link} isn't a ZIP: ${unzip.stderr}`);
    const files = spawnSync("find", [at, "-type", "f"], {
      encoding: "utf8",
    }).stdout;
    seen.push(files.replaceAll(at, ""));
    for (const f of files.split("\n").filter((f) => f !== ""))
      if (readFileSync(f).includes("MADE-UP-SIGN-IN"))
        fail(`${f} has the person's sign-in`);
    // Their commit comes back from the bundle, onto the repository's own history.
    if (files.includes("commits.bundle")) {
      const heads = spawnSync(
        "git",
        ["bundle", "list-heads", join(at, "commits.bundle")],
        { encoding: "utf8" },
      );
      if (heads.status !== 0) fail(`a bundle isn't one: ${heads.stderr}`);
      seen.push(heads.stdout);
    }
  }
  step("the downloads", seen.join("\n---\n"));
  const all = seen.join("\n");
  for (const w of ["draft.md", "list.txt", "commits.bundle"])
    if (!all.includes(w)) fail(`no download has ${w}`);
  const to = process.argv.indexOf("--pictures");
  if (to !== -1)
    step(
      "pictures",
      await savedPictures(BASE, session, process.argv[to + 1] ?? dir),
    );
}

try {
  const admin = await claimFirstAdminSession(BASE, CODE, ADMIN);
  const person = async (
    login: string,
  ): Promise<{ readonly token: string; readonly session: string }> => {
    await did(admin.token, "POST", "/api/v3/admin/users", { login });
    const link = await did(admin.session, "POST", "/api/admin/signin/links", {
      login,
    });
    return await signInByLink(BASE, String(field(link, "url")), login, login);
  };
  const { token: bob } = await person(OWNER);
  const { token: cal, session } = await person(PERSON);
  readers.push(["the person's", cal], ["the organization owner's", bob]);

  // The organization's private repository, the person's own, and one they may only read.
  await did(bob, "POST", "/api/v3/admin/organizations", { login: ORG });
  const vault = await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
    name: "vault",
    private: true,
    auto_init: true,
  });
  const membership = await did(
    bob,
    "PUT",
    `/api/v3/orgs/${ORG}/memberships/${PERSON}`,
    { role: "member" },
  );
  if (field(membership, "state") === "pending")
    await did(cal, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
  await did(bob, "PUT", `/api/v3/repos/${ORG}/vault/collaborators/${PERSON}`, {
    permission: "push",
  });
  await did(cal, "POST", "/api/v3/user/repos", {
    name: "notes",
    private: true,
    auto_init: true,
  });
  await did(admin.token, "POST", "/api/v3/user/repos", {
    name: "pub",
    private: false,
    auto_init: true,
  });

  // The person makes a codespace on the organization's repository, and it comes up.
  const made = await did(cal, "POST", "/api/v3/user/codespaces", {
    repository_id: field(vault, "id"),
    ...(UNUSED ? { retention_period_minutes: 0 } : {}),
  });
  const name = String(field(made, "name"));
  step("POST /user/codespaces", made);
  const up = await until(
    "the codespace wasn't Available",
    10,
    () => call(cal, "GET", `/api/v3/user/codespaces/${name}`),
    (r) => field(r.body, "state") === "Available",
  );
  step("the codespace", up.last.body);
  const [id] = containers();
  if (id === undefined) throw new Error("no container for the codespace");

  // Work in it, never pushed: githostd pushes only to clones whose remote is its own githost.
  const host = inside(id, "printenv GITHOST_URL").trim();
  const clone = (repo: string, dir: string, commit: boolean): string => {
    const authed = host.replace("://", `://${PERSON}:${cal}@`);
    return inside(
      id,
      [
        `git clone -q ${authed}/${repo}.git ${dir}`,
        `git -C ${dir} remote set-url origin ${host}/${repo}.git`,
        `echo "not pushed from ${dir}" > ${dir}/draft.md`,
        ...(commit
          ? [
              `git -C ${dir} add draft.md`,
              `git -C ${dir} -c user.name=cal -c user.email=cal@walk.test commit -qm "Work in ${dir}"`,
            ]
          : []),
        `git -C ${dir} status --short`,
      ].join(" && "),
    );
  };
  // The codespace's own repository is in /workspaces, outside the person's home, as its setup clones it.
  const setUp = inside(
    id,
    "test -d /workspaces/vault/.git && echo yes || echo no",
  ).trim();
  if (setUp !== "yes") {
    unpaused(id);
    execFileSync("docker", [
      "exec",
      "-u",
      "root",
      id,
      "sh",
      "-c",
      "mkdir -p /workspaces && chmod 1777 /workspaces",
    ]);
  }
  const vaultWork =
    setUp === "yes"
      ? inside(
          id,
          [
            `echo "not pushed from vault" > /workspaces/vault/draft.md`,
            `git -C /workspaces/vault add draft.md`,
            `git -C /workspaces/vault -c user.name=cal -c user.email=cal@walk.test commit -qm "Work in vault"`,
            `git -C /workspaces/vault status --short`,
          ].join(" && "),
        )
      : clone(`${ORG}/vault`, "/workspaces/vault", true);
  step("work in the codespace", {
    vault: `${setUp === "yes" ? "the setup's clone" : "cloned here"}: ${vaultWork}`,
    notes: clone(`${PERSON}/notes`, "notes", false),
    pub: clone(`${ADMIN}/pub`, "pub", true),
    clean: inside(
      id,
      `git clone -q ${host.replace("://", `://${PERSON}:${cal}@`)}/${PERSON}/notes.git clean && git -C clean remote set-url origin ${host}/${PERSON}/notes.git && echo cloned`,
    ),
  });

  const large = LARGE ? ["one.bin", "two.bin", "three.bin", "four.bin"] : [];
  const blobs = large.map((f) =>
    inside(
      id,
      `head -c 40000000 /dev/urandom > ${VAULT}/${f} && git -C ${VAULT} hash-object ${f}`,
    ).trim(),
  );
  if (LARGE) inside(id, `head -c 120000000 /dev/urandom > ${VAULT}/whole.bin`);

  if (UNUSED) {
    inside(id, "echo 'buy bread' > list.txt");
    // Their Claude sign-in, made up: no download has it.
    inside(
      id,
      "mkdir -p .claude && echo MADE-UP-SIGN-IN > .claude/.credentials.json",
    );
  }

  // It sleeps, its disk saved, as a closed laptop's would.
  await did(cal, "POST", `/api/v3/user/codespaces/${name}/stop`);
  await until(
    "the codespace didn't go to sleep",
    10,
    async () => containers().length,
    (n) => n === 0,
  );
  step("asleep", await call(cal, "GET", `/api/v3/user/codespaces/${name}`));

  if (REFUSED) {
    const rule = encodeURIComponent("ended/**");
    await did(
      bob,
      "PUT",
      `/api/v3/repos/${ORG}/vault/branches/${rule}/protection`,
      {
        required_status_checks: null,
        required_pull_request_reviews: null,
        restrictions: null,
        enforce_admins: true,
        block_creations: true,
      },
    );
  }

  if (UNUSED) await unused(name, cal, session);
  else await accessEnds(name, admin.token, bob, cal, large, blobs);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (failures.length > 0)
    console.log(`\n--- githostd's keep record ---\n${keepRecord()}`);
  for (const [who, token] of readers)
    step(
      `${who} notices`,
      await call(token, "GET", "/api/v3/user/notices?all=true").catch(String),
    );
  if (failures.length > 0) {
    const mine = said.filter(
      (l) =>
        !l.includes("matching-refs") &&
        /runner|keep|codespace|rror|warn|refus/i.test(l),
    );
    console.log(
      "\n--- serve, about the runner and the keep ---\n" +
        mine.slice(-150).join("\n"),
    );
    console.log(
      "\n--- githostd, during the keep ---\n" + githostd.slice(-200).join("\n"),
    );
    const all = execFileSync(
      "docker",
      ["ps", "-aq", "--filter", "name=githost-ac-"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((l) => l !== "");
    for (const id of all) {
      const out = spawnSync("docker", ["logs", "--tail", "200", id], {
        encoding: "utf8",
      });
      console.log(`\n--- container ${id} ---\n${out.stdout}${out.stderr}`);
    }
  }
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failures.length > 0 ? "\nwalk: FAILED" : "\nwalk: passed");
process.exit(failures.length > 0 ? 1 : 0);

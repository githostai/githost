import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { TARGETS } from "../../apps/auth/src/release/runner-list.ts";
import { formula } from "./formula.ts";
import { formulaSum, keyIn, readList } from "./list.ts";

const folder = mkdtempSync(join(tmpdir(), "cut-test-"));
process.on("exit", () => {
  rmSync(folder, { recursive: true, force: true });
});
const [bin, list, published, tap] = ["bin", "list", "published", "tap"].map(
  (name) => {
    const made = join(folder, name);
    mkdirSync(made);
    return made;
  },
) as [string, string, string, string];

// Our own git server's main, with the commit the release is built from, and one more that isn't on it.
const clone = join(folder, "clone");
const git = (...args: string[]): string => {
  const r = spawnSync(
    "git",
    [
      ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
      ...["-C", clone, ...args],
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
mkdirSync(clone);
git("init", "--quiet", "--initial-branch=main");
git("commit", "--quiet", "--allow-empty", "-m", "ours");
const COMMIT = git("rev-parse", "HEAD");
git("init", "--quiet", "--bare", join(folder, "ours"));
git("remote", "add", "origin", join(folder, "ours"));
git("push", "--quiet", "origin", "main");
git("commit", "--quiet", "--allow-empty", "-m", "one that isn't on it");
const ELSEWHERE = git("rev-parse", "HEAD");
/** GitHub's records of main's builds: for each, the commit release.yml was read from, and its files' sums by name. */
interface Build {
  readonly from: string;
  readonly files: Readonly<Record<string, string>>;
}
const records = join(folder, "records");
const attest = (...builds: Build[]): void => {
  writeFileSync(records, JSON.stringify(builds));
};

// GitHub, as far as `list` and `take-back` ask it: one release that's out, its files, and the tap's folder.
writeFileSync(
  join(bin, "gh"),
  `#!${process.execPath}
const { cpSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2);
const listed = ${JSON.stringify(join(tap, "runner-versions.txt"))};
const said = args.join(" ");
if (said.startsWith("api repos/githostai/githost/releases"))
  console.log(JSON.stringify([{ id: 1, tag_name: "runner-v1.2.3", draft: false, target_commitish: "${COMMIT}" }]));
else if (said.startsWith("release download runner-v1.2.3"))
  cpSync(${JSON.stringify(published)}, args[args.indexOf("-D") + 1], { recursive: true });
else if (said === "api repos/githostai/homebrew-tap/contents/")
  console.log(JSON.stringify(existsSync(listed) ? [{ name: "runner-versions.txt", sha: "old" }] : []));
else if (said.startsWith("api -X PUT repos/githostai/homebrew-tap/contents/runner-versions.txt")) {
  const body = JSON.parse(readFileSync(0, "utf8"));
  if (existsSync(listed) !== (body.sha === "old")) process.exit(1);
  writeFileSync(listed, Buffer.from(body.content, "base64"));
} else if (said.startsWith("attestation verify") && said.includes("--source-ref refs/heads/main --signer-workflow githostai/githost/.github/workflows/release.yml")) {
  const sum = createHash("sha256").update(readFileSync(args[2])).digest("hex");
  const builds = JSON.parse(readFileSync(${JSON.stringify(records)}, "utf8")).filter((b) => Object.values(b.files).includes(sum));
  if (builds.length === 0) { console.error("no attestations found"); process.exit(1); }
  console.log(JSON.stringify(builds.map((b) => ({ verificationResult: {
    signature: { certificate: { sourceRepositoryDigest: b.from } },
    statement: { subject: Object.entries(b.files).map(([name, sha256]) => ({ name, digest: { sha256 } })) },
  } }))));
} else {
  console.error("not asked for in this test: " + said);
  process.exit(1);
}
`,
);
chmodSync(join(bin, "gh"), 0o755);

const sum = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const names = TARGETS.map((t) => `githost-runner-1.2.3-${t}`);
for (const name of names) writeFileSync(join(published, name), name);
const rb = formula("githost-runner", "1.2.3", {
  "aarch64-apple-darwin": sum(
    "githost-runner-1.2.3-aarch64-apple-darwin.tar.gz",
  ),
  "x86_64-apple-darwin": sum("githost-runner-1.2.3-x86_64-apple-darwin.tar.gz"),
  "aarch64-unknown-linux-musl": sum(
    "githost-runner-1.2.3-aarch64-unknown-linux-musl.tar.gz",
  ),
  "x86_64-unknown-linux-musl": sum(
    "githost-runner-1.2.3-x86_64-unknown-linux-musl.tar.gz",
  ),
});
for (const [name, text] of [
  ["SHA256SUMS", names.map((n) => `${sum(n)}  ${n}\n`).join("")],
  ["BUILT-FROM", `githost-runner 1.2.3 was built from ${COMMIT}\n`],
  ["githost-runner.rb", rb],
  ["install.sh", "sh"],
  ["install.ps1", "ps1"],
] as const)
  writeFileSync(join(published, name), text);

const cut = (...args: string[]): { status: number | null; said: string } => {
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cut.ts"), ...args],
    {
      encoding: "utf8",
      cwd: clone,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
        RUNNER_LIST: list,
      },
    },
  );
  return { status: r.status, said: r.stdout + r.stderr };
};

void test("a release is listed from its own files, taken back, and never listed again", async () => {
  assert.match(cut("list", "1.2.3").said, /ENOENT/, "without a key");
  spawnSync(process.execPath, [
    join(import.meta.dirname, "list-key.ts"),
    join(list, "key"),
  ]);
  const { open } = await keyIn(join(list, "key"));
  const copy = join(tap, "runner-versions.txt");

  const files = Object.fromEntries(
    ["BUILT-FROM", ...names].map((n) => [
      n,
      sum(readFileSync(join(published, n), "utf8")),
    ]),
  );
  attest({ from: COMMIT, files });
  assert.match(cut("list", "1.2.3").said, /is missing/, "without a list");
  assert.equal(cut("first").status, 0);
  assert.match(cut("first").said, /there already/);

  // A file that isn't what its sum says is never signed for.
  const swapped = join(published, names[0] ?? "");
  writeFileSync(swapped, "something else");
  assert.match(cut("list", "1.2.3").said, /isn't what its sum says/);
  // Nor a release whose files were all replaced together, which agree with each other and have no record.
  const sums = readFileSync(join(published, "SHA256SUMS"), "utf8");
  const [target = ""] = names;
  for (const [file, text] of [
    ["SHA256SUMS", sums],
    ["githost-runner.rb", rb],
  ] as const)
    writeFileSync(
      join(published, file),
      text.replaceAll(sum(target), sum("something else")),
    );
  assert.match(cut("list", "1.2.3").said, /no record says/);
  // Though each has a good record of its own, as an older version's archives under these names would.
  attest(
    { from: COMMIT, files },
    { from: COMMIT, files: { [target]: sum("something else") } },
    {
      from: COMMIT,
      files: {
        ...files,
        [target]: sum("another"),
        "githost-runner-1.2.2-aarch64-apple-darwin.tar.gz":
          sum("something else"),
      },
    },
  );
  assert.match(cut("list", "1.2.3").said, /no record says/);
  writeFileSync(join(published, "SHA256SUMS"), sums);
  writeFileSync(join(published, "githost-runner.rb"), rb);
  writeFileSync(swapped, names[0] ?? "");
  // Nor one built from a commit that isn't on our own main.
  attest({ from: ELSEWHERE, files });
  assert.match(cut("list", "1.2.3").said, /isn't on our own main/);
  attest();
  assert.match(cut("list", "1.2.3").said, /no attestations found/);
  attest({ from: COMMIT, files });
  assert.ok(!existsSync(copy));

  const listed = cut("list", "1.2.3");
  assert.equal(listed.status, 0, listed.said);
  const one = await readList(readFileSync(copy), open);
  assert.equal(one.number, 2);
  const [entry] = one.versions;
  assert.ok(entry !== undefined);
  assert.deepEqual(
    entry.files,
    Object.fromEntries(names.map((n) => [n, sum(n)])),
  );
  assert.equal(entry.formula, formulaSum(rb));
  assert.equal(entry.commit, COMMIT);

  // The copy people read can be put back or emptied; the next list still follows the last one signed.
  writeFileSync(copy, "");
  const taken = cut("take-back", "1.2.3");
  assert.equal(taken.status, 0, taken.said);
  const two = await readList(readFileSync(copy), open);
  assert.equal(two.number, 3);
  assert.equal(
    two.versions.every((v) => v.takenBack),
    true,
  );
  writeFileSync(copy, "");
  assert.equal(cut("list").status, 0);
  assert.equal((await readList(readFileSync(copy), open)).number, 3);
  assert.match(cut("list", "1.2.3").said, /on the list already/);
  assert.match(cut("take-back", "1.2.3").said, /taken back already/);
  assert.match(cut("list", "9.9.9").said, /isn't out/);

  // A new key's list goes on from the old one's, with what was taken back, and only by its public key.
  const old = join(folder, "old-list");
  renameSync(join(list, "list"), old);
  rmSync(join(list, "key"));
  spawnSync(process.execPath, [
    join(import.meta.dirname, "list-key.ts"),
    join(list, "key"),
  ]);
  const next = await keyIn(join(list, "key"));
  assert.match(cut("first").said, /begin from it/);
  assert.match(cut("first", old, next.open).said, /signature is wrong/);
  assert.equal(cut("first", old, open).status, 0);
  assert.equal(cut("list").status, 0);
  const moved = await readList(readFileSync(copy), next.open);
  assert.equal(moved.number, 4);
  assert.deepEqual(moved.versions, two.versions);
});

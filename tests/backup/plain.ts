#!/usr/bin/env node
// A whole instance backed up and restored where nothing serves the acceptance interface, as on nearly
// every self-hosted githost (docs/selfhost/backup.md). run.ts's instances serve it, and the two differ:
// the organization `acceptance` is in every directory from the start, with an account behind it only
// once the interface is used. A backup that asked for that account failed on every instance but ours.
//
//   node tests/backup/plain.ts          (the gate runs it; GITHOST_PREBUILT is honored)
//
// 1. Two instances are served without ACCEPTANCE_TOKEN. The first gets one of each thing a backup
//    keeps apart: a person, an organization, an agent with a grant and a status, a repository with a
//    commit and an issue.
// 2. The first is backed up whole, with nothing failed, and restored onto the second as its Container
//    runs it (restore-local.ts), with nothing failed or left out.
// 3. The accounts, the status, the commit and the issue are read back there.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { keysIn } from "../../config/keys.ts";
import { backupAll, client, told } from "../../scripts/backup.ts";
import { statusesDir } from "../../scripts/backup-statuses.ts";
import { signInByLink } from "../signin/claim.ts";
import { restoreLocally } from "./restore-local.ts";
import { instances, since } from "../upgrade/serve.ts";

const work = mkdtempSync(join(tmpdir(), "githost-plain-"));
const log = (s: string): void => {
  process.stderr.write(`[plain] ${s}\n`);
};
const { serve, cleanup } = instances({
  work,
  root: resolve(import.meta.dirname, "../.."),
  log,
  acceptance: randomBytes(16).toString("hex"),
});
const problems: string[] = [];
const REPO = "plainorg/notes";
const SAID = "Reading the notes";

/** The logins in a backup's accounts file. */
const loginsIn = (dir: string): string[] =>
  readFileSync(join(dir, "accounts.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(1)
    .map((l) => (JSON.parse(l) as { login: string }).login)
    .sort();

async function main(): Promise<void> {
  const t0 = performance.now();
  const states = ["plain", "plain-empty"].map((n) => join(work, n));
  for (const s of states) mkdirSync(s, { recursive: true });
  const [from = "", to = ""] = states;
  const [a, b] = await Promise.all([
    serve(from, "plain", { served: false }),
    serve(to, "plain-empty", { served: false }),
  ]);
  const root = client(a.base, a.admin);

  // A person, signed in by an administrator's link, who makes the rest.
  await root.json("PUT", "/api/admin/accounts/hal", {
    body: { admin: false, token: false },
  });
  const { url } = await client(a.base, a.adminSession).json<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    { body: { login: "hal" } },
  );
  const { token } = await signInByLink(a.base, url, "hal", "hal");
  const hal = client(a.base, token);
  await hal.json("POST", "/api/v3/admin/organizations", {
    body: { login: "plainorg" },
  });
  await hal.json("POST", "/api/v3/orgs/plainorg/repos", {
    body: { name: "notes", private: true },
  });
  await hal.json("PUT", `/api/v3/repos/${REPO}/contents/README.md`, {
    body: {
      message: "Notes",
      content: Buffer.from("kept\n").toString("base64"),
    },
  });
  await hal.json("POST", `/api/v3/repos/${REPO}/issues`, {
    body: { title: "Keep this" },
  });
  const agent = await hal.json<{ token: string }>(
    "POST",
    "/api/v3/user/agents",
    { body: { name: "scribe" } },
  );
  const said = await fetch(`${a.base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agent.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "status", arguments: { text: SAID } },
    }),
  });
  const answer = await said.text();
  if (!said.ok || answer.includes('"isError":true'))
    throw new Error(`status: ${String(said.status)} ${answer}`);

  const dir = join(work, "backup");
  const backup = await backupAll(root, dir);
  for (const f of backup.failed) problems.push(`backup: ${JSON.stringify(f)}`);
  // With the accounts failed there's nothing to restore, and the line above says why.
  if (backup.accounts === null) return;
  const logins = loginsIn(dir);
  const want = ["hal", "hal/scribe", "plainorg", "root"];
  if (logins.join() !== want.join())
    problems.push(`backup: the accounts are ${logins.join(", ")}`);
  log(`backed up ${String(logins.length)} accounts after ${since(t0)}`);

  const r = await restoreLocally({
    base: b.base,
    admin: b.admin,
    engineKeys: keysIn(join(to, "keys.json")).service.engine ?? "",
    dir,
    scratch: join(work, "scratch"),
  });
  for (const x of r.refused) problems.push(`restore: api refused ${x}`);
  for (const f of r.failed) problems.push(`restore: ${JSON.stringify(f)}`);
  if (r.exit !== 0 || r.run.ended === undefined)
    problems.push(`restore: it exited ${String(r.exit)}`);
  if (r.leftOut.length > 0)
    problems.push(`restore: left out ${r.leftOut.join(", ")}`);

  // Read on the second instance, by its own administrator and in a backup of it.
  const there = client(b.base, b.admin);
  const again = join(work, "again");
  const second = await backupAll(there, again);
  for (const f of second.failed)
    problems.push(`backup of the restored instance: ${JSON.stringify(f)}`);
  if (second.accounts !== null && loginsIn(again).join() !== want.join())
    problems.push(`restored accounts: ${loginsIn(again).join(", ")}`);
  if (!second.done.includes(REPO)) problems.push(`restored: no ${REPO}`);
  const statuses = readFileSync(
    join(statusesDir(again), "tables", "hal.jsonl"),
    "utf8",
  );
  if (!statuses.includes(SAID)) problems.push("restored: the status is gone");
  const refs = (d: string): string =>
    readFileSync(join(d, REPO, "tables", "refs.jsonl"), "utf8");
  const oids = (d: string): string =>
    [...refs(d).matchAll(/\b[0-9a-f]{40}\b/g)].map((m) => m[0]).join();
  if (oids(dir) === "" || oids(dir) !== oids(again))
    problems.push("restored: the branch isn't at the commit it was");
  if (
    !readFileSync(join(again, REPO, "tables", "issues.jsonl"), "utf8").includes(
      "Keep this",
    )
  )
    problems.push("restored: the issue is gone");
  await Promise.all([a.stop(), b.stop()]);
  log(`done in ${since(t0)}`);
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(sig, () => {
    log(`${sig}: stopping`);
    void cleanup().then(() => process.exit(130));
  });
try {
  await main();
} catch (e) {
  problems.push(`error: ${told(e)}`);
}
await cleanup();
if (problems.length > 0) {
  console.log(`backup-plain: FAIL (logs in ${work})\n\n${problems.join("\n")}`);
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
console.log("backup-plain: ok");

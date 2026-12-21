// `node --test tests/backup/gone-account.test.ts`: an organization deleted while a backup runs
// (githost/githost#362). It's left out with its agents and everyone else's accounts, audit logs and
// statuses are saved. One listed still is read once more: saved if it answers now, and else a failure.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { backupAudit } from "../../scripts/backup-audit.ts";
import { backupStatuses } from "../../scripts/backup-statuses.ts";
import {
  exportAccounts,
  StatusError,
  type Client,
} from "../../scripts/backup.ts";

const LISTED = [
  { name: "harbor", type: "Organization" },
  { name: "harbor/scout", type: "Bot" },
  { name: "mona", type: "User" },
];

const named = { account: {}, repository: {}, team: {}, project: {} };

/**
 * An instance whose harbor answers 404 once listed: deleted, so it's listed no more; restored by the
 * second listing; or at fault, listed all along.
 */
function instance(harbor: "deleted" | "restored" | "at fault"): Client {
  let listings = 0;
  const answer = (path: string): unknown => {
    const { pathname } = new URL("http://127.0.0.1" + path);
    if (pathname === "/api/admin/export/accounts") {
      listings++;
      return listings === 1 || harbor !== "deleted"
        ? LISTED
        : LISTED.filter((x) => x.name === "mona");
    }
    if (pathname === "/api/admin/signin") return {};
    const its = decodeURIComponent(pathname).includes("/harbor");
    if (its && !(harbor === "restored" && listings > 1))
      throw new StatusError(404, `GET ${path}: 404`);
    if (pathname.endsWith("/plan")) return { assignment: null };
    if (pathname.endsWith("/agents-all"))
      return { agents: [], unnamed: [], next: null };
    if (pathname.endsWith("/audit"))
      return {
        entries: [{ seq: 1, entry: {} }],
        named,
        next: null,
        through: "1",
      };
    if (pathname.endsWith("/names")) return { names: [], named, next: null };
    if (pathname.endsWith("/statuses"))
      return { statuses: [{ id: 1 }], next: null };
    return { login: its ? "harbor" : "mona", type: its ? "Bot" : "User" };
  };
  const json = <T>(_: string, path: string): Promise<T> =>
    // Async, so a refusal is a rejection, as the real client's is.
    Promise.resolve().then(() => answer(path) as T);
  return {
    base: "http://127.0.0.1",
    json,
    req: async (method, path) => Response.json(await json(method, path)),
  };
}

const inFolder = async (f: (dir: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "gone-account-"));
  try {
    await f(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

void test("an organization deleted during a backup is left out, and everyone else is saved", () =>
  inFolder(async (dir) => {
    const file = join(dir, "accounts.jsonl");
    assert.equal(await exportAccounts(instance("deleted"), file), 1);
    const [, ...lines] = readFileSync(file, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.map((l) => (JSON.parse(l) as { login: string }).login),
      ["mona"],
    );
    assert.deepEqual(await backupStatuses(instance("deleted"), dir), {
      owners: 1,
      statuses: 1,
    });
    assert.equal((await backupAudit(instance("deleted"), dir)).entries, 1);
  }));

void test("one that answers 404 and is listed still fails, and leaves nothing half-written", () =>
  inFolder(async (dir) => {
    const said = /harbor(\/scout)? is listed still, yet it answered 404 twice/;
    const c = () => instance("at fault");
    await assert.rejects(
      exportAccounts(c(), join(dir, "accounts.jsonl")),
      said,
    );
    await assert.rejects(backupStatuses(c(), dir), said);
    await assert.rejects(backupAudit(c(), dir), said);
    assert.deepEqual(
      readdirSync(dir).filter((n) => !n.endsWith(".partial")),
      [],
    );
  }));

void test("one deleted and restored during a backup is saved with the rest", () =>
  inFolder(async (dir) => {
    const file = join(dir, "accounts.jsonl");
    assert.equal(await exportAccounts(instance("restored"), file), 3);
    assert.deepEqual(await backupStatuses(instance("restored"), dir), {
      owners: 2,
      statuses: 2,
    });
    assert.equal((await backupAudit(instance("restored"), dir)).entries, 2);
  }));

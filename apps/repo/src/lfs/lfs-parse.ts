// What the lfs aspect's routes are sent, read once at the edge: a body this deploy can't read is a 400
// contract error, never a guess.
import { HttpError } from "@githost/lib/http-error";
import * as Parse from "../issues/issues-parse.ts";
import type { RepoName } from "../packs/packs.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_BATCH, MAX_LENT } from "./lfs.ts";

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isVisibility = (v: unknown): v is Repo.Visibility =>
  v === "public" || v === "private" || v === "internal";

function oidOf(v: unknown): string {
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v)
    ? v
    : Parse.contract("oid must be a SHA-256 in lowercase hex");
}

function askedOf(v: unknown): Lfs.Asked {
  const b = Parse.record(v);
  const bytes = b["bytes"];
  return {
    oid: oidOf(b["oid"]),
    bytes:
      typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
        ? bytes
        : Parse.contract("bytes must be a size"),
  };
}

const refOf = (v: unknown): string | undefined =>
  v === undefined ? undefined : Parse.str(v, "ref");

function parseBatch(body: unknown): Lfs.Batch {
  const b = Parse.record(body);
  const { operation, files } = b;
  if (operation !== "upload" && operation !== "download")
    return Parse.contract("operation must be upload or download");
  if (!Array.isArray(files)) return Parse.contract("files must be a list");
  // Counted before any is read.
  if (files.length > MAX_BATCH)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "a batch names at most " + String(MAX_BATCH) + " files",
    });
  return { operation, files: files.map(askedOf), ref: refOf(b["ref"]) };
}

function parseVerify(body: unknown): Lfs.Verify {
  return { ...askedOf(body), ref: refOf(Parse.record(body)["ref"]) };
}

function parseThrough(body: unknown): Lfs.Through {
  const b = Parse.record(body);
  return { oid: oidOf(b["oid"]), ref: refOf(b["ref"]) };
}

function repoOf(owner: unknown, name: unknown): RepoName {
  return typeof owner === "string" &&
    typeof name === "string" &&
    owner !== "" &&
    name !== ""
    ? { owner, name }
    : Parse.contract("a repository is an owner and a name");
}

function sinceOf(v: unknown): Lfs.Since {
  const { at, oid } = Parse.record(v);
  return typeof at === "number" && Number.isSafeInteger(at)
    ? { at, oid: oid === "" ? "" : oidOf(oid) }
    : Parse.contract("since takes {at, oid}");
}

/** Files asked for by name, by their SHA-256s. */
function parseNamed(v: unknown): readonly string[] {
  return Array.isArray(v) && v.length <= MAX_LENT
    ? v.map(oidOf)
    : Parse.contract("named must be at most " + String(MAX_LENT) + " files");
}

function parseLoan(body: unknown): Lfs.Loan {
  const b = Parse.record(body);
  const { networkId } = b;
  const { repoId, visibility } = Parse.record(b["borrower"]);
  const ask = Parse.record(b["ask"]);
  const { named } = ask;
  if (!isId(networkId) || !isId(repoId) || !isVisibility(visibility))
    return Parse.contract(
      "lent takes {networkId, borrower: {repoId, visibility}, ask}",
    );
  const borrower = { repoId, visibility };
  if (named === undefined)
    return { networkId, borrower, ask: { since: sinceOf(ask["since"]) } };
  return { networkId, borrower, ask: { named: parseNamed(named) } };
}

/** The repository a service body names. */
function parseRepo(body: unknown): RepoName {
  const repo = Parse.record(Parse.record(body)["repo"]);
  return repoOf(repo["owner"], repo["name"]);
}

export {
  parseBatch,
  parseLoan,
  parseNamed,
  parseRepo,
  parseThrough,
  parseVerify,
  repoOf,
};

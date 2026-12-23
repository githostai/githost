// What the lfs aspect's routes are sent, read once at the edge: a body this deploy can't read is a 400
// contract error, never a guess.
import { HttpError } from "@githost/lib/http-error";
import * as Parse from "../issues/issues-parse.ts";
import type { RepoName } from "../packs/packs.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_BATCH } from "./lfs.ts";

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

/** The repository a service body names. */
function parseRepo(body: unknown): RepoName {
  const repo = Parse.record(Parse.record(body)["repo"]);
  return repoOf(repo["owner"], repo["name"]);
}

export { parseBatch, parseRepo, parseThrough, parseVerify, repoOf };

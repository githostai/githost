// What a session's agent has changed and not pushed, as its runner saw it: file names and line counts,
// never a file's contents or a commit's subject. Checked here field by field, so nothing else a runner
// sends is ever kept, and a path that names a place outside the agent's folder is refused.
import { HttpError } from "@githost/lib/http-error";
import type * as Session from "../session/session.ts";

/** The most a report may be, as bytes of JSON. A runner cuts its list to fit, and `total` still counts every file. */
const MAX_CHANGES_BYTES = 128 * 1024;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function fieldsOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalid(what + " is an object");
  return Object.fromEntries(Object.entries(value));
}

function countOf(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw invalid(what + " is a count");
  return value;
}

/** Lines, or null where they aren't counted: a binary file, or a very large one. */
const linesOf = (value: unknown, what: string): number | null =>
  value === null ? null : countOf(value, what);

/** A path from a folder down: never one from the root, nor one that climbs out ("" is the folder itself). */
function pathOf(value: unknown, what: string): string {
  if (
    typeof value !== "string" ||
    /^([/\\]|[A-Za-z]:[/\\])/.test(value) ||
    value.split(/[/\\]/).includes("..")
  )
    throw invalid(what + " is a path inside the agent's folder");
  return value;
}

function fileOf(value: unknown): Session.ChangedFile {
  const f = fieldsOf(value, "each file");
  if (typeof f["gone"] !== "boolean" || typeof f["new"] !== "boolean")
    throw invalid("gone, new: true or false");
  return {
    path: pathOf(f["path"], "a file's path"),
    was: f["was"] === null ? null : pathOf(f["was"], "was"),
    added: linesOf(f["added"], "added"),
    deleted: linesOf(f["deleted"], "deleted"),
    gone: f["gone"],
    new: f["new"],
  };
}

function cloneOf(value: unknown): Session.ChangedClone {
  const c = fieldsOf(value, "each clone");
  const { branch, files, unsure } = c;
  if (branch !== null && typeof branch !== "string")
    throw invalid("branch is a name, or null");
  if (typeof unsure !== "boolean") throw invalid("unsure: true or false");
  if (!Array.isArray(files)) throw invalid("files is a list");
  const total = countOf(c["total"], "total");
  if (total < files.length) throw invalid("total counts every file");
  return {
    path: pathOf(c["path"], "a clone's path"),
    branch,
    commits: countOf(c["commits"], "commits"),
    total,
    unsure,
    files: files.map(fileOf),
  };
}

/** PUT /transcripts/:session/changes' body, with only the fields githost keeps. */
function parseChanges(body: unknown): readonly Session.ChangedClone[] {
  const { clones } = fieldsOf(body, "the body");
  if (!Array.isArray(clones)) throw invalid("clones is a list");
  return clones.map(cloneOf);
}

export { MAX_CHANGES_BYTES, parseChanges };

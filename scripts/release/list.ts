// Writing the signed list of the githost-runner versions a computer may update to by itself. Its format, and what
// githost holds it to, are in apps/auth/src/release/runner-list.ts, which reads back whatever is written here before it
// goes anywhere. How its key is changed is in docs/contributing/runners.md ("Making a release").
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  isRefused,
  PURPOSE,
  readRunnerList,
  type Listed,
  type RunnerList,
} from "../../apps/auth/src/release/runner-list.ts";
import { MATTERS } from "./formula.ts";

/** A version as it's signed: githost works out an entry's digest for itself. */
export type Entry = Omit<Listed, "digest">;

/** Both halves of the key: `sign` never leaves this process, `open` is what githost's source has. */
export interface ListKey {
  readonly sign: webcrypto.CryptoKey;
  readonly open: string;
}

const bytesOf = (data: string | Uint8Array): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(typeof data === "string" ? Buffer.from(data) : data);

/** The key in a file list-key.ts made. */
export async function keyIn(file: string): Promise<ListKey> {
  const pkcs8 = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  const { subtle } = webcrypto;
  const sign = await subtle.importKey("pkcs8", pkcs8, "Ed25519", true, [
    "sign",
  ]);
  const { x } = await subtle.exportKey("jwk", sign);
  if (x === undefined) throw new Error(`${file} has no public half`);
  return { sign, open: Buffer.from(x, "base64url").toString("base64") };
}

/**
 * The formula's sum, as the list has it: without the two lines saying what a release mends, which are only ever shown
 * as text and may be reworded with no new release. Only lines of exactly that form are left out.
 */
export function formulaSum(formula: string): string {
  const kept = formula.split("\n").filter((line) => !MATTERS.test(line));
  return createHash("sha256").update(kept.join("\n")).digest("hex");
}

/** The list in a file, or an error with why it isn't one. */
export async function readList(
  file: string | Uint8Array,
  open: string,
): Promise<RunnerList> {
  const list = await readRunnerList(bytesOf(file), open);
  if (isRefused(list)) throw new Error(`the list is refused: ${list.refused}`);
  return list;
}

/** An entry as the file has it: these fields and no others. */
function signedOf(entry: Entry): Record<string, unknown> {
  const { version, commit, formula, files, takenBack } = entry;
  return { version, commit, formula, files, taken_back: takenBack };
}

/**
 * Refuses a list that does more to the last one than add entries and take versions back. A version taken back never
 * returns: one that turns out to have been fine is released again under a new number.
 */
function follows(
  last: RunnerList | undefined,
  versions: readonly Entry[],
): void {
  for (const was of last?.versions ?? []) {
    const is = versions.find((v) => v.version === was.version);
    if (is === undefined)
      throw new Error(`${was.version} is missing from the next list`);
    if (was.takenBack && !is.takenBack)
      throw new Error(`${was.version} was taken back, and can't return`);
    if (
      !isDeepStrictEqual(
        { ...signedOf(is), taken_back: was.takenBack },
        signedOf(was),
      )
    )
      throw new Error(`${was.version} isn't what the last list says`);
  }
}

/** The file of the list that follows `last`, signed, and read back as githost will read it. */
export async function writeList(
  last: RunnerList | undefined,
  versions: readonly Entry[],
  key: ListKey,
): Promise<string> {
  follows(last, versions);
  const said = {
    number: (last?.number ?? 0) + 1,
    versions: versions.map(signedOf),
  };
  const signed = `${PURPOSE}\n${JSON.stringify(said, undefined, 2)}\n`;
  const signature = await webcrypto.subtle.sign(
    "Ed25519",
    key.sign,
    bytesOf(signed),
  );
  const file = `${Buffer.from(signature).toString("base64")}\n${signed}`;
  await readList(file, key.open);
  return file;
}

/** The last list's versions and this release. A version is listed once. */
export function withRelease(
  last: RunnerList | undefined,
  release: Entry,
): readonly Entry[] {
  const there = last?.versions ?? [];
  if (there.some((v) => v.version === release.version))
    throw new Error(`${release.version} is on the list already`);
  return [...there, release];
}

/** The last list's versions, with this one taken back: no computer moves to it from then on. */
export function takeBack(last: RunnerList, version: string): readonly Entry[] {
  const listed = last.versions.find((v) => v.version === version);
  if (listed === undefined) throw new Error(`${version} isn't on the list`);
  if (listed.takenBack) throw new Error(`${version} is taken back already`);
  return last.versions.map((v) =>
    v === listed ? { ...v, takenBack: true } : v,
  );
}

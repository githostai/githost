// The githost-runner versions a computer may update to by itself, as the list that whoever releases it signs
// (githost/githost#1182). This is the one place that answers "may this version go out?".
//
// The file, UTF-8 with "\n" line ends:
//   line 1: the signature in base64, Ed25519 over every byte after that line's end
//   line 2: PURPOSE, so nothing else that key signs can be taken for a list
//   then:   {"number": 7, "versions": [{"version", "commit", "formula", "files", "taken_back"}]}
//
// Whatever is wrong with a list, it's refused whole: whoever signs it mends it, and nothing is guessed. One with a
// lower number than the last one read is refused too.

const PURPOSE = "githost-runner versions a computer may update to by itself, 1";

/**
 * The most bytes a list is. An entry is about 1 KB and none ever leaves, and a githost that isn't updated must go on
 * reading it for years: this is some four thousand versions.
 */
const LIST_MAX = 4 * 1024 * 1024;

/**
 * What's listed waits this long, from when this githost first saw it just so, before a computer takes it by itself:
 * the time there is to take a version back.
 */
const WAIT_MS = 24 * 3_600_000;

/**
 * How many of the newest versions are kept: about two weeks of them at the most we've released. An older one is
 * offered to nobody.
 */
const KEPT = 50;

/** A list read longer ago than this offers nothing: it's read every hour, so the reading has stopped. */
const FRESH_MS = 3 * 3_600_000;

/**
 * Versions that never go out, whatever a list says, and the lowest number a list may have: that of the newest list
 * when this was last changed. When a version is taken back, add it here, and raise the number to that of the list
 * that says so.
 */
const WITHDRAWN: readonly string[] = [];
const NUMBER_FLOOR = 3;

const TARGETS = [
  "aarch64-apple-darwin.tar.gz",
  "x86_64-apple-darwin.tar.gz",
  "aarch64-unknown-linux-musl.tar.gz",
  "x86_64-unknown-linux-musl.tar.gz",
  "aarch64-pc-windows-msvc.zip",
  "x86_64-pc-windows-msvc.zip",
] as const;

/** A version as the list has it. */
interface Listed {
  /** "0.9.13". */
  readonly version: string;
  /** The commit it was built from. */
  readonly commit: string;
  /** The SHA-256 of the Homebrew formula that names it. */
  readonly formula: string;
  /** The SHA-256 of each of its archives, by the archive's name. */
  readonly files: Readonly<Record<string, string>>;
  readonly takenBack: boolean;
  /** The SHA-256 of all of the above, so the same version listed any other way is told apart. */
  readonly digest: string;
}

/** An entry, and when this githost first saw it as it is, in every list since. */
interface Seen {
  readonly version: string;
  /** The entry's own digest. */
  readonly digest: string;
  readonly at: number;
}

interface RunnerList {
  /** One more with each change. */
  readonly number: number;
  /** The SHA-256 of what was signed: two lists with one number are told apart by it. */
  readonly digest: string;
  readonly versions: readonly Listed[];
}

/** Why a list isn't taken, in words for whoever has to mend it. */
interface Refused {
  readonly refused: string;
  /** Somebody is told of it at once: it can't pass by itself, as GitHub not answering does. */
  readonly atOnce: boolean;
}

/** The newest list this githost has taken. */
interface Held {
  readonly number: number;
  readonly digest: string;
}

type Target = (typeof TARGETS)[number];

const isTarget = (value: unknown): value is Target =>
  TARGETS.some((target) => target === value);

/** The name of a version's archive for `target`. */
const archiveOf = (version: string, target: string): string =>
  `githost-runner-${version}-${target}`;

const VERSION = /^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const refuse = (refused: string, atOnce = false): Refused => ({
  refused,
  atOnce,
});

const isRefused = (value: object): value is Refused => "refused" in value;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;

function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!BASE64.test(text) || text.length % 4 !== 0) return undefined;
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  hex(await crypto.subtle.digest("SHA-256", bytes));

const matching = (value: unknown, form: RegExp): string | undefined =>
  typeof value === "string" && form.test(value) ? value : undefined;

/** The sums of exactly the six archives a version has, or undefined. */
function filesOf(
  value: unknown,
  version: string,
): Readonly<Record<string, string>> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const said = new Map<string, unknown>(Object.entries(value));
  const files: Record<string, string> = {};
  for (const target of TARGETS) {
    const name = archiveOf(version, target);
    const sum = matching(said.get(name), SHA256);
    if (sum === undefined) return undefined;
    files[name] = sum;
  }
  return said.size === TARGETS.length ? files : undefined;
}

async function listedOf(value: unknown): Promise<Listed | undefined> {
  const version = matching(field(value, "version"), VERSION);
  const commit = matching(field(value, "commit"), SHA1);
  const formula = matching(field(value, "formula"), SHA256);
  const takenBack = field(value, "taken_back");
  if (
    version === undefined ||
    commit === undefined ||
    formula === undefined ||
    typeof takenBack !== "boolean"
  )
    return undefined;
  const files = filesOf(field(value, "files"), version);
  if (files === undefined) return undefined;
  // `files` is in TARGETS' order, whatever the list's was.
  const whole = JSON.stringify([version, commit, formula, files, takenBack]);
  const digest = await sha256(new TextEncoder().encode(whole));
  return { version, commit, formula, files, takenBack, digest };
}

/** What the signed JSON says, or why it can't be taken. */
async function listOf(
  value: unknown,
  digest: string,
): Promise<RunnerList | Refused> {
  const number = field(value, "number");
  const entries = field(value, "versions");
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
    return refuse("its number isn't a whole number from 1");
  if (!Array.isArray(entries)) return refuse("it lists no versions");
  const versions: Listed[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of (entries as readonly unknown[]).entries()) {
    const listed = await listedOf(entry);
    if (listed === undefined)
      return refuse(`its entry ${String(i + 1)} can't be read`);
    if (seen.has(listed.version))
      return refuse(`it has ${listed.version} twice`);
    seen.add(listed.version);
    versions.push(listed);
  }
  return { number, digest, versions };
}

/** The list in `file`, if `publicKey` (32 bytes, in base64) signed it; otherwise why it isn't taken. */
async function readRunnerList(
  file: Uint8Array<ArrayBuffer>,
  publicKey: string,
): Promise<RunnerList | Refused> {
  if (file.length > LIST_MAX) return refuse("it's too large");
  const end = file.indexOf(0x0a);
  if (end < 0) return refuse("it has no signature", true);
  const signature = fromBase64(
    String.fromCharCode(...file.subarray(0, Math.min(end, 100))),
  );
  if (signature?.length !== 64) return refuse("it has no signature", true);
  const key = fromBase64(publicKey);
  if (key?.length !== 32)
    throw new Error("the list's public key isn't 32 bytes in base64");
  // The very bytes that are read below are the ones checked.
  const signed = file.slice(end + 1);
  const good = await crypto.subtle.verify(
    "Ed25519",
    await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]),
    signature,
    signed,
  );
  if (!good) return refuse("its signature is wrong", true);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      signed,
    );
  } catch {
    return refuse("it isn't UTF-8");
  }
  if (!text.startsWith(PURPOSE + "\n"))
    return refuse("what's signed isn't a list of githost-runner versions");
  let value: unknown;
  try {
    value = JSON.parse(text.slice(PURPOSE.length + 1));
  } catch {
    return refuse("it isn't JSON");
  }
  return await listOf(value, await sha256(signed));
}

/** Why `list` can't take the place of the newest one taken; undefined where it can, or is that one. */
function outdated(
  list: RunnerList,
  held: Held | undefined,
  floor: number = NUMBER_FLOOR,
): string | undefined {
  if (list.number < floor)
    return `its number, ${String(list.number)}, is below ${String(floor)}, the lowest this githost takes`;
  if (held === undefined || list.number > held.number) return undefined;
  if (list.number < held.number)
    return `its number, ${String(list.number)}, is lower than ${String(held.number)}, which was read before`;
  return list.digest === held.digest
    ? undefined
    : `it isn't the list numbered ${String(list.number)} that was read before`;
}

/**
 * When each of `versions` was first seen, to keep in place of `before`. An entry that changed in any way, or that was
 * gone from a list and is back, was first seen now, and waits its day again.
 */
function seenIn(
  versions: readonly Listed[],
  before: readonly Seen[],
  now: number,
): readonly Seen[] {
  return versions.map(
    ({ version, digest }) =>
      before.find((s) => s.version === version && s.digest === digest) ?? {
        version,
        digest,
        at: now,
      },
  );
}

/** Whether a listing may go out to computers that update by themselves. */
function mayGoOut(
  listed: Listed,
  seen: readonly Seen[],
  now: number,
  withdrawn: readonly string[],
): boolean {
  if (listed.takenBack || withdrawn.includes(listed.version)) return false;
  // The very entry that has waited, and not only its version.
  const first = seen.find(
    (s) => s.version === listed.version && s.digest === listed.digest,
  );
  return first !== undefined && now - first.at >= WAIT_MS;
}

/** What this githost keeps of the list, in a row of its own (migrations/d1-signin/0012-runner-list.sql). */
interface KeptList {
  /** The newest list taken; undefined before the first. It stays through a list that can't be read or is refused. */
  readonly held: Held | undefined;
  /** When a list was last read and taken. */
  readonly readAt: number;
  /** When each of its newest entries was first seen as it is. */
  readonly seen: readonly Seen[];
  /** Its newest entries, newest first; none where the last read gave no list. */
  readonly versions: readonly Listed[];
  /** Why the last read gave none, where one was to be expected; undefined where nothing is wrong. */
  readonly fault: Refused | undefined;
}

const NOTHING_KEPT: KeptList = {
  held: undefined,
  readAt: 0,
  seen: [],
  versions: [],
  fault: undefined,
};

/** A version's three numbers; undefined for anything else, such as a build between two releases ("0.9.13-dev"). */
const numbersOf = (version: string): readonly number[] | undefined =>
  VERSION.test(version) ? version.split(".").map(Number) : undefined;

/** Above 0 where `a` is the newer; undefined where either can't be compared. */
function compared(a: string, b: string): number | undefined {
  const [x, y] = [numbersOf(a), numbersOf(b)];
  if (x === undefined || y === undefined) return undefined;
  for (const [i, n] of x.entries()) {
    const d = n - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** What to keep once `read` came: a list, why it was refused, or that there's no file. */
function keptFrom(
  read: RunnerList | Refused | "missing",
  kept: KeptList,
  now: number,
  floor: number = NUMBER_FLOOR,
): KeptList {
  const none = (fault: Refused | undefined): KeptList => ({
    ...kept,
    versions: [],
    fault,
  });
  // Before the first list there's nothing to miss.
  if (read === "missing")
    return none(kept.held === undefined ? undefined : refuse("it isn't there"));
  if (isRefused(read)) return none(read);
  const old = outdated(read, kept.held, floor);
  if (old !== undefined) return none(refuse(old, true));
  const versions = read.versions
    .toSorted((a, b) => compared(b.version, a.version) ?? 0)
    .slice(0, KEPT);
  return {
    held: { number: read.number, digest: read.digest },
    readAt: now,
    seen: seenIn(versions, kept.seen, now),
    versions,
    fault: undefined,
  };
}

/**
 * What a computer that runs `running` and updates by itself is offered: the newest listing that may go out and is
 * newer; undefined where there's none. Not only the newest there is: with several releases a day, that one has
 * nearly always yet to wait its day, and nobody would ever be offered any.
 */
function offered(
  running: string,
  kept: KeptList,
  now: number,
  withdrawn: readonly string[] = WITHDRAWN,
): Listed | undefined {
  // Where the reading itself has stopped, nobody has looked whether something was taken back.
  if (now - kept.readAt > FRESH_MS) return undefined;
  return kept.versions.find(
    (v) =>
      (compared(v.version, running) ?? 0) > 0 &&
      mayGoOut(v, kept.seen, now, withdrawn),
  );
}

const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const listIn = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? (value as readonly unknown[]) : [];

function storedSeen(value: unknown): readonly Seen[] {
  const version = matching(field(value, "version"), VERSION);
  const digest = matching(field(value, "digest"), SHA256);
  const at = field(value, "at");
  return version === undefined || digest === undefined || !whole(at)
    ? []
    : [{ version, digest, at }];
}

/** What's kept, from its row; an entry that can't be read as strictly as the list's own is none. */
async function storedList(row: {
  readonly number: number;
  readonly digest: string;
  readonly kept: string;
}): Promise<KeptList> {
  let value: unknown;
  try {
    value = JSON.parse(row.kept);
  } catch {
    value = undefined;
  }
  const readAt = field(value, "readAt");
  const refused = field(field(value, "fault"), "refused");
  const versions = await Promise.all(
    listIn(field(value, "versions")).map((v) =>
      listedOf({
        version: field(v, "version"),
        commit: field(v, "commit"),
        formula: field(v, "formula"),
        files: field(v, "files"),
        taken_back: field(v, "takenBack"),
      }),
    ),
  );
  return {
    held:
      row.number === 0 ? undefined : { number: row.number, digest: row.digest },
    readAt: whole(readAt) ? readAt : 0,
    seen: listIn(field(value, "seen")).flatMap(storedSeen),
    versions: versions.filter((v) => v !== undefined),
    fault:
      typeof refused === "string"
        ? refuse(refused, field(field(value, "fault"), "atOnce") === true)
        : undefined,
  };
}

export type { Held, KeptList, Listed, Refused, RunnerList };
export {
  FRESH_MS,
  KEPT,
  LIST_MAX,
  NOTHING_KEPT,
  NUMBER_FLOOR,
  PURPOSE,
  TARGETS,
  WAIT_MS,
  archiveOf,
  isRefused,
  isTarget,
  keptFrom,
  offered,
  readRunnerList,
  refuse,
  storedList,
};

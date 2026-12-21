// githost's releases, as an instance knows them. `releases.json` at the repository's root lists every one,
// newest first, and a deploy carries the list it was built from: a release in the public copy that isn't in
// its own is one it doesn't have. So a deploy from `main` between two releases knows where it stands too,
// with no tag read and nothing to configure.
//
// Every githost already running reads the public copy, however old it is, so the format only gains
// fields. What it says is shown to administrators as text: an entry carries no link, so whoever could
// change that file couldn't send them anywhere.
import listed from "../../../../releases.json" with { type: "json" };

/** A release, as releases.json lists it. */
interface Release {
  /** "1.2.0", or "1.2". */
  readonly version: string;
  /** The day it was published, "2027-01-31". */
  readonly date: string;
  /** What it changes for whoever runs a githost, in a sentence; for a security fault, what somebody could have done with it. */
  readonly changes: string;
  /** What whoever runs a githost has to do before updating to it, in a sentence; undefined when nothing. */
  readonly before: string | undefined;
  /** The security fault it fixes, by the first release that has it; undefined when it fixes none. */
  readonly security: { readonly since: string } | undefined;
}

/** A release this githost doesn't have. */
interface NewerRelease extends Release {
  /** It fixes a security fault in the version this githost runs. */
  readonly urgent: boolean;
}

/** The most releases taken from the list, newest first. */
const MAX_LISTED = 200;
/** The most characters of a sentence kept. */
const MAX_SENTENCE = 400;
const VERSION = /^\d{1,4}(\.\d{1,4}){1,2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function parseRelease(value: unknown): Release | undefined {
  const version = field(value, "version");
  const date = field(value, "date");
  const changes = field(value, "changes");
  const before = field(value, "before");
  const security = field(value, "security");
  if (
    typeof version !== "string" ||
    !VERSION.test(version) ||
    typeof date !== "string" ||
    !DATE.test(date) ||
    typeof changes !== "string"
  )
    return undefined;
  const since = field(security, "since");
  return {
    version,
    date,
    changes: changes.trim().slice(0, MAX_SENTENCE),
    before:
      typeof before === "string" && before.trim() !== ""
        ? before.trim().slice(0, MAX_SENTENCE)
        : undefined,
    // A fault whose start can't be read is one from the beginning: hurried for nothing beats never told.
    security:
      security === undefined || security === null
        ? undefined
        : { since: typeof since === "string" ? since : "" },
  };
}

/** The releases a list names, newest first; undefined when it isn't such a list. An entry that can't be read is left out. */
function parseReleases(value: unknown): readonly Release[] | undefined {
  const releases = field(value, "releases");
  if (!Array.isArray(releases)) return undefined;
  const entries: readonly unknown[] = releases;
  return entries.slice(0, MAX_LISTED).flatMap((entry) => {
    const release = parseRelease(entry);
    return release === undefined ? [] : [release];
  });
}

/** The releases this build was made with. */
const OWN: readonly Release[] = parseReleases(listed) ?? [];

/**
 * The published releases that `own`, a build's list, doesn't have, newest first. One is urgent when it
 * fixes a fault the build has: one there since a release the build includes, or since before anybody can
 * say. A build from before the first release may have any of them.
 */
function newerThan(
  own: readonly Release[],
  published: readonly Release[],
): readonly NewerRelease[] {
  const has = new Set(own.map((r) => r.version));
  return published
    .filter((r) => !has.has(r.version))
    .map((r) => ({
      ...r,
      urgent:
        r.security !== undefined &&
        (has.size === 0 ||
          r.security.since === "" ||
          has.has(r.security.since)),
    }));
}

export type { NewerRelease, Release };
export { OWN, newerThan, parseReleases };

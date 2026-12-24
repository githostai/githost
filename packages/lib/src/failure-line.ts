// What a log says of an error githost caught (githost#1050): one string, with the reason in words. Workers Logs
// keeps a string whole, but of an Error handed to console it keeps only the stack, which says where and never
// what, and nothing of its causes. So whatever is caught is logged with failureLine, and scripts/sources.ts
// refuses an error handed to console any other way.
//
// Words are also where a secret or somebody's text could reach the log: an error quotes what it was reading. So
// they're cleaned here first, and where a pattern can't tell, it's the reason that goes: the status, the type,
// the kind of error and the stack are always kept, and they say where to look.
import { HttpError } from "./http-error.ts";

/** What stands where something was left out. */
const LEFT_OUT = "…";
/** At most this many characters of one error's words. */
const MAX_WORDS = 400;
/** At most this many causes under an error, and frames of its stack. */
const MAX_CAUSES = 3;
const MAX_FRAMES = 12;

/** Cloudflare's own failure, whose reference is what its support asks for: kept whole. */
const CLOUDFLARES = /^internal error; reference = [a-z0-9]{16,40}$/;

/**
 * A run of letters and digits that could be a key: long with both in it, or shorter with both cases or all in
 * capitals. A `/` is in base64 as it is in a path, so each part is looked at, and one that looks random takes the
 * whole run.
 */
const looksRandom = (run: string): boolean =>
  run
    .split("/")
    .some(
      (part) =>
        /\d/.test(part) &&
        ((part.length >= 24 && /[A-Za-z]/.test(part)) ||
          (part.length >= 16 && /^[A-Z0-9]+$/.test(part)) ||
          (part.length >= 12 && /[a-z]/.test(part) && /[A-Z]/.test(part))),
    );

/** One of githost's own Workers and objects, as a binding is asked: `https://repo/…`, `https://account.local/…`. */
const OURS = /^[a-z][a-z0-9-]*(?:\.local)?$/;

/**
 * An address without what can hold a key: no user or password, no query, and no path either unless it's one of
 * githost's own, since a webhook's path is often its secret.
 */
function addressShown(address: string): string {
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^/?#]*)([^?#]*)/i.exec(
    address,
  );
  if (parts === null) return LEFT_OUT;
  const [, scheme = "", host = "", path = ""] = parts;
  if (path === "" || path === "/") return scheme + host;
  return scheme + host + (OURS.test(host) ? path : "/" + LEFT_OUT);
}

/**
 * An error's words as a log may keep them, for a line that has a reason in words and no error. What's left out: everything after the first line (a parser prints
 * the file there), what's in quotes (from the first to the last, since what's quoted may hold quotes, and to the
 * end where they don't close), an address's password, query and outside path, email addresses, and whatever is
 * named or shaped like a key. A commit's id and a UUID keep their beginnings.
 *
 * Every pattern here is bounded: an error's words can be as long, and as odd, as whoever wrote them likes.
 */
function wordsShown(words: string): string {
  if (CLOUDFLARES.test(words)) return words;
  const line = (words.split(/[\r\n]/, 1)[0] ?? "").slice(0, MAX_WORDS * 4);
  const shown = line
    .replace(/"(?:.*"|.*$)/, `"${LEFT_OUT}"`)
    .replace(/“(?:.*”|.*$)/, `“${LEFT_OUT}”`)
    .replace(/‘(?:.*\u2019|.*$)/, `‘${LEFT_OUT}\u2019`)
    .replace(/`(?:.*`|.*$)/, `\`${LEFT_OUT}\``)
    // An apostrophe is the same character, so a quote that opens stands after a space or a bracket, and one that
    // closes before neither a letter nor a digit. V8's `(reading 'name')` is a name in githost's code, and stays.
    .replace(
      /(^|[\s([{<=:,])(?<!\((?:reading|setting) )'(?:.*'(?![A-Za-z0-9])|.*$)/,
      `$1'${LEFT_OUT}'`,
    )
    .replaceAll(/\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s'<>]+/gi, addressShown)
    .replaceAll(/(\/[^\s?]{0,400})\?[^\s)]+/g, `$1?${LEFT_OUT}`)
    .replaceAll(/[^\s<>(),;:@]{1,100}@[^\s<>(),;:@]{1,200}/g, LEFT_OUT)
    // A header's value may have spaces in it, so the rest of the line goes.
    .replace(/(authorization|cookie)\b.*$/i, `$1 ${LEFT_OUT}`)
    .replaceAll(/\b(Bearer|Basic)\s+\S+/gi, `$1 ${LEFT_OUT}`)
    .replaceAll(
      /((?:key|token|secret|password|passwd|signature)[\w-]{0,40})\s?[=:]\s?[^\s,;)]+/gi,
      `$1=${LEFT_OUT}`,
    )
    .replaceAll(
      /(?:gh[a-z]_|github_pat_|sk-|sk_|rk_|whsec_|xox[a-z]-)[A-Za-z0-9_-]{8,}/g,
      LEFT_OUT,
    )
    .replaceAll(
      /(?<![A-Za-z0-9-])([0-9a-f]{8})(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![A-Za-z0-9-])/g,
      `$1${LEFT_OUT}`,
    )
    .replaceAll(
      /(?<![A-Za-z0-9])([0-9a-f]{10})[0-9a-f]{14,}(?![A-Za-z0-9])/g,
      `$1${LEFT_OUT}`,
    )
    .replaceAll(/[A-Za-z0-9+/_=-]{12,}/g, (run) =>
      looksRandom(run) ? LEFT_OUT : run,
    );
  return shown.length > MAX_WORDS
    ? shown.slice(0, MAX_WORDS) + LEFT_OUT
    : shown;
}

/** An error's status where it has one: HttpError's, and the errors shaped like it (Stripe's, the website's). */
function statusOf(e: Error): string {
  const status: unknown = Reflect.get(e, "status");
  const type = e instanceof HttpError ? e.type : undefined;
  return (
    (typeof status === "number" ? " " + String(status) : "") +
    (type === undefined ? "" : " " + type)
  );
}

/** What's under an error: what it came from, and for several failures at once, the first few. */
function under(e: Error, depth: number): string {
  if (depth >= MAX_CAUSES) return "";
  const several: readonly unknown[] =
    e instanceof AggregateError ? e.errors.slice(0, MAX_CAUSES) : [];
  return (
    several.map((one) => `; one: ${textOf(one, depth + 1)}`).join("") +
    (e.cause === undefined ? "" : `; cause: ${textOf(e.cause, depth + 1)}`)
  );
}

function textOf(e: unknown, depth: number): string {
  if (typeof e === "string") return `(a string, not an Error) ${wordsShown(e)}`;
  if (typeof e === "object" && e !== null && !(e instanceof Error))
    return `(an object, not an Error) {${Object.keys(e).slice(0, 10).join(", ")}}`;
  if (!(e instanceof Error))
    return `(${e === null ? "null" : typeof e}, not an Error)`;
  const kind =
    e.constructor.name === e.name ? e.name : `${e.constructor.name} ${e.name}`;
  const words = e.message === "" ? "(no message)" : wordsShown(e.message);
  return `${kind}${statusOf(e)}: ${words}${under(e, depth)}`;
}

/** `read`, or that it couldn't be: this is called where something has failed already, so it never throws itself. */
function orUnread(read: () => string): string {
  try {
    return read();
  } catch {
    return "(an error that couldn't be read)";
  }
}

/**
 * Whatever was thrown, in one line: its kind, its status, its words (wordsShown) and its causes. Of something that
 * isn't an Error, only what kind of thing it is and its fields' names: its values may be anything.
 */
const errorText = (e: unknown): string => orUnread(() => textOf(e, 0));

/**
 * Where it was thrown: its stack's frames, each on its own line. Never the lines above them, which repeat the
 * message as it was: a line of the message may look like a frame, so the message goes first.
 */
function framesOf(e: unknown): string {
  if (!(e instanceof Error) || e.stack === undefined) return "";
  const at = e.stack.indexOf(e.message);
  // Its message was changed since, so nothing tells the frames from the words it had.
  if (at === -1) return "";
  return e.stack
    .slice(at + e.message.length)
    .split("\n")
    .filter((l) => /^\s+at .*[:(<]/.test(l))
    .slice(0, MAX_FRAMES)
    .map((l) => "\n" + l)
    .join("");
}

/**
 * The line to log for an error that was caught: what was being done (`git: a push failed (r1)`), then what went
 * wrong and where. `console.error(failureLine("…", error))`, at whichever level it deserves.
 */
const failureLine = (doing: string, error: unknown): string =>
  `${doing}: ${orUnread(() => textOf(error, 0) + framesOf(error))}`;

export { errorText, failureLine, wordsShown };

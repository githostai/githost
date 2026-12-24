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

/** A name in the code, as V8 quotes one: `(reading 'foo')`. Anything else in quotes is somebody's. */
const NAME_IN_CODE = /^[A-Za-z_$][\w$]{0,39}$/;

/**
 * A run of letters and digits that could be a key: long with both in it, or shorter with both cases or all in capitals.
 * A `/` is in base64 as it is in a path, so each part is looked at, and one that looks random takes the whole run.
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

/**
 * An address without what can hold a key: no user or password, no query, and no path either unless it's one of
 * githost's own Workers (`https://repo/…`), since a webhook's path is often its secret.
 */
function addressShown(address: string): string {
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^/?#]*)([^?#]*)/i.exec(
    address,
  );
  if (parts === null) return LEFT_OUT;
  const [, scheme = "", host = "", path = ""] = parts;
  if (path === "" || path === "/") return scheme + host;
  return scheme + host + (host.includes(".") ? "/" + LEFT_OUT : path);
}

/**
 * An error's words as a log may keep them. What's left out: everything after the first line (a parser prints
 * the file there), what's in quotes (from the first to the last, since what's quoted may hold quotes), an
 * address's password, query and outside path, email addresses, and whatever is named or shaped like a key. A
 * commit's id keeps its first 10 characters.
 */
function cleaned(words: string): string {
  const line = (words.split(/[\r\n]/, 1)[0] ?? "")
    // Bounded before the patterns below, so none of them runs over a whole file.
    .slice(0, MAX_WORDS * 4);
  const shown = line
    .replace(/"[^]*"|"[^]*$/, `"${LEFT_OUT}"`)
    .replace(/“[^]*”|“[^]*$/, `“${LEFT_OUT}”`)
    .replace(/`[^]*`|`[^]*$/, `\`${LEFT_OUT}\``)
    // A single quote is an apostrophe too, so one that opens stands after a space or a bracket.
    .replace(
      /(^|[\s([{=:,])'([^]*)'(?![A-Za-z0-9])/,
      (_, before: string, quoted: string) =>
        `${before}'${NAME_IN_CODE.test(quoted) && !looksRandom(quoted) ? quoted : LEFT_OUT}'`,
    )
    .replaceAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi, addressShown)
    .replaceAll(/(\/[^\s?]*)\?[^\s)]+/g, `$1?${LEFT_OUT}`)
    .replaceAll(/[^\s<>(),;:]+@[^\s<>(),;:]+/g, LEFT_OUT)
    .replaceAll(/\b(Bearer|Basic)\s+\S+/gi, `$1 ${LEFT_OUT}`)
    .replaceAll(
      /([\w-]*(?:key|token|secret|password|passwd|authorization|cookie|signature)[\w-]*)\s*[=:]\s*[^\s,;)]+/gi,
      `$1=${LEFT_OUT}`,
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

/**
 * Whatever was thrown, in one line: its kind, its status, its words (cleaned) and its causes. Of something that
 * isn't an Error, only what kind of thing it is and its fields' names: its values may be anything.
 */
function errorText(e: unknown, depth = 0): string {
  if (typeof e === "string") return `(a string, not an Error) ${cleaned(e)}`;
  if (typeof e === "object" && e !== null && !(e instanceof Error))
    return `(an object, not an Error) {${Object.keys(e).slice(0, 10).join(", ")}}`;
  if (!(e instanceof Error))
    return `(${e === null ? "null" : typeof e}, not an Error)`;
  const kind =
    e.constructor.name === e.name ? e.name : `${e.constructor.name} ${e.name}`;
  const words = e.message === "" ? "(no message)" : cleaned(e.message);
  return (
    `${kind}${statusOf(e)}: ${words}` +
    (e.cause === undefined || depth >= MAX_CAUSES
      ? ""
      : `; cause: ${errorText(e.cause, depth + 1)}`)
  );
}

/**
 * Where it was thrown: its stack's frames, each on its own line. Never the lines above them, which repeat the
 * message as it was: a line of the message may look like a frame, so the message goes first.
 */
function framesOf(e: unknown): string {
  if (!(e instanceof Error) || e.stack === undefined) return "";
  const at = e.stack.indexOf(e.message);
  // Its message was changed since, so nothing tells the frames from the words it had.
  if (at === -1) return "";
  const after = e.stack.slice(at + e.message.length);
  return after
    .split("\n")
    .filter((l) => /^\s+at .*[:(<]/.test(l))
    .slice(0, MAX_FRAMES)
    .map((l) => "\n" + l)
    .join("");
}

/**
 * The line to log for an error that was caught: what was being done (`git: a push failed (r1):`), then what went
 * wrong and where. `console.error(failureLine("…:", error))`, at whichever level it deserves.
 */
const failureLine = (doing: string, error: unknown): string =>
  `${doing} ${errorText(error)}${framesOf(error)}`;

export { errorText, failureLine };

// The Keys pages' forms, read and put into words: where a key may go as someone types it, and what's
// wrong beside the field it's about. Pure, so it's tested without a Worker. The key itself is read here
// and goes to repo; it's never in what a form is filled with again (KeyTyped has no place for one).
import { refusedName } from "@githost/lib/key-names";
import * as KeyPlace from "@githost/lib/key-place";
import { KNOWN_KEYS } from "@githost/lib/known-keys";
import { formText } from "./form.ts";
import { momentOn } from "./format.ts";

/** A field of the forms: what a problem is about. `form`: none of them. */
export type KeyField =
  | "name"
  | "about"
  | "key"
  | "hosts"
  | "header"
  | "requests"
  | "agent"
  | "until"
  | "form";
export type KeyProblems = Partial<Record<KeyField, string>>;

/** In the order the forms have them, so the first with a problem is the one to focus. */
const ORDER: readonly KeyField[] = [
  "name",
  "key",
  "hosts",
  "header",
  "requests",
  "agent",
  "until",
  "about",
  "form",
];
export const firstProblem = (problems: KeyProblems): KeyField | undefined =>
  // What's wrong comes before what only has to be pasted again because of it.
  ORDER.find((f) => problems[f] !== undefined && problems[f] !== PASTE_AGAIN) ??
  (problems.key === undefined ? undefined : "key");

/** Beside the key, when something else kept it from being saved. */
export const PASTE_AGAIN =
  "Paste the key again. githost doesn't keep one it didn't save.";
/** When a change to a saved key needs the key: other addresses or headers, fewer included (it's sealed
 * to them), or more requests from someone who didn't save it. */
export const PASTE_FOR_CHANGE = "Paste the key again. This change needs it.";
/** Whether what's said beside the key only asks for it again: nothing typed there was wrong. */
export const onlyAsks = (why: string | undefined): boolean =>
  why === PASTE_AGAIN || why === PASTE_FOR_CHANGE;

/** How the key goes in a request. `held`: as it already does, which the other choices can't say. */
export type KeyHow = "bearer" | "basic" | "header" | "held";

/** What the forms are filled with: everything someone typed but the key. */
export interface KeyTyped {
  readonly name: string;
  readonly about: string;
  readonly hosts: string;
  readonly how: KeyHow;
  readonly header: string;
  /** Any request (true), only the named ones (false), or neither chosen yet (null). */
  readonly any: boolean | null;
  readonly requests: string;
}

export const EMPTY_KEY: KeyTyped = {
  name: "",
  about: "",
  hosts: "",
  how: "bearer",
  header: "",
  any: false,
  requests: "",
};

/** Before a repository's name where the form that gives a key offers agents and repositories together. */
export const IN = "Any agent working in ";

const MAX_KEY = 8 * 1024;

const howOf = (headers: readonly KeyPlace.Header[]): KeyHow => {
  const [only, second] = headers;
  if (only === undefined || second !== undefined) return "held";
  if (only.how === "bare") return "header";
  return only.header === "authorization" ? only.how : "held";
};

/** A saved place as the change form shows it. */
export function typedOf(place: KeyPlace.Place): KeyTyped {
  const how = howOf(place.headers);
  return {
    ...EMPTY_KEY,
    hosts: place.hosts.join("\n"),
    how,
    header: how === "header" ? (place.headers[0]?.header ?? "") : "",
    any: place.calls === null,
    requests: (place.calls ?? []).map(callText).join("\n"),
  };
}

export const callText = (call: KeyPlace.Call): string =>
  call.method + " " + call.path;

/** How the key goes, in words ("a bearer token", "the X-Api-Key header"), after "Sent as". */
export function headerText(h: KeyPlace.Header): string {
  const name = h.header.replace(/(^|-)[a-z]/g, (x) => x.toUpperCase());
  return h.how === "bearer"
    ? name === "Authorization"
      ? "a bearer token"
      : `a bearer token in ${name}`
    : h.how === "basic"
      ? "a Basic sign-in"
      : `the ${name} header`;
}

const isHow = (v: string): v is KeyHow =>
  v === "bearer" || v === "basic" || v === "header" || v === "held";

const useOf = (use: string): boolean | null =>
  use === "any" ? true : use === "named" ? false : null;

export function readTyped(form: FormData): KeyTyped {
  const how = formText(form, "how", "bearer");
  return {
    name: formText(form, "name").trim(),
    about: formText(form, "about").trim(),
    hosts: formText(form, "hosts").trim(),
    how: isHow(how) ? how : "bearer",
    header: formText(form, "header").trim(),
    any: useOf(formText(form, "use")),
    requests: formText(form, "requests").trim(),
  };
}

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** An address as people paste one: a whole URL stands for its host. A port stays, so it's refused. */
function hostOf(text: string): string {
  const url = /^https:\/\/([^/?#]+)/i.exec(text);
  return (url?.[1] ?? text).toLowerCase();
}

/** The field each of repo's names for one is about, as its words for what's wrong begin. */
const FIELD_OF: ReadonlyMap<string, KeyField> = new Map([
  ["name", "name"],
  ["value", "key"],
  ["hosts", "hosts"],
  ["headers", "header"],
  ["calls", "requests"],
  ["until", "until"],
  ["agents", "agent"],
  ["repositories", "agent"],
]);

/** Repo's words for a field ("calls: "/a//b" has an empty segment") as a sentence. */
const sentence = (why: string): string => {
  const text = why.replace(/^\w+: /, "");
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
};

/** One on a line. A whole URL, as an agent or a service's docs write one, stands for its path at these `hosts`. */
function readRequests(
  text: string,
  hosts: readonly string[],
  held: readonly KeyPlace.Call[],
): { calls: readonly KeyPlace.Call[] } | { problem: string } {
  const calls: KeyPlace.Call[] = [];
  for (const line of lines(text)) {
    const [, verb = "", at = ""] = /^([a-z]+)\s+(\S+)$/i.exec(line) ?? [];
    const method = verb.toUpperCase();
    const [, host, rest = ""] = /^https:\/\/([^/?#]+)(.*)$/i.exec(at) ?? [];
    if (host !== undefined && !hosts.includes(host.toLowerCase()))
      return {
        problem: `“${line}” goes to ${host.toLowerCase()}, which isn't an address the key may go to above.`,
      };
    const path = host === undefined ? at : rest === "" ? "/" : rest;
    if (path === "" || !path.startsWith("/"))
      return {
        problem: `“${line}” needs a method and a path, such as GET /v1/deliveries/**.`,
      };
    if (path.includes("?"))
      return { problem: `Leave the ? and what follows it out of “${line}”.` };
    const was = held.find((c) => c.method === method && c.path === path);
    const call = {
      // The record of use says a request by its name; one githost named keeps it.
      name: was?.name ?? `${method} ${path}`.slice(0, 64),
      method,
      path,
    };
    const place = KeyPlace.readPlace({
      hosts: ["example.com"],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [call],
    });
    if (typeof place === "string") return { problem: sentence(place) };
    calls.push(...(place.calls ?? []));
  }
  return calls.length === 0
    ? { problem: "Say at least one request, or choose any request." }
    : { calls };
}

/**
 * How a key goes that's typed as a bearer token or a Basic sign-in: that one way, or every way in Authorization that a
 * service githost knows takes it, when that's one of them. GitHub's API is sent a bearer token and git a Basic sign-in,
 * with the same key, so one way alone would stop its pushes (githost#1115).
 */
export function signInHeaders(
  hosts: readonly string[],
  how: "bearer" | "basic",
): readonly KeyPlace.Header[] {
  const known = KNOWN_KEYS.find((k) =>
    hosts.every((h) => k.where.hosts.includes(h)),
  );
  const taken = (known?.where.headers ?? []).filter(
    (h) => h.header === "authorization",
  );
  return taken.some((h) => h.how === how)
    ? taken
    : [{ header: "authorization", how }];
}

/** Where the key may go, as typed; or what's wrong, by field. `held`: the place it has now. */
export function readWhere(
  typed: KeyTyped,
  held?: KeyPlace.Place,
): { place: KeyPlace.Place } | { problems: KeyProblems } {
  const problems: KeyProblems = {};
  const hosts = lines(typed.hosts).map(hostOf);
  const bad = hosts.find((h) => KeyPlace.readHost(h) === undefined);
  if (hosts.length === 0)
    problems.hosts = "Say where it may go, such as api.example.com.";
  else if (bad !== undefined)
    problems.hosts = `“${bad}” isn't a whole public address, such as api.example.com. Leave out any port, path or wildcard.`;
  const headers: readonly KeyPlace.Header[] =
    typed.how === "held" && held !== undefined
      ? held.headers
      : typed.how === "header"
        ? [{ header: typed.header.toLowerCase(), how: "bare" }]
        : signInHeaders(hosts, typed.how === "basic" ? "basic" : "bearer");
  if (typed.how === "header" && typed.header === "")
    problems.header = "Name the header, such as X-Api-Key.";
  const requests =
    typed.any === null
      ? {
          problem:
            "Choose what it may be used for there: only the requests you name, or any request.",
        }
      : typed.any
        ? { calls: null }
        : readRequests(typed.requests, hosts, held?.calls ?? []);
  if ("problem" in requests) problems.requests = requests.problem;
  if ("problem" in requests || Object.keys(problems).length > 0)
    return { problems };
  const place = KeyPlace.readPlace({ hosts, headers, calls: requests.calls });
  if (typeof place !== "string") return { place };
  const field = place.startsWith("headers")
    ? "header"
    : place.startsWith("calls")
      ? "requests"
      : "hosts";
  return {
    problems: {
      [field]:
        field === "header"
          ? `A key can't go in a header called “${typed.header}”.`
          : sentence(place),
    },
  };
}

/** Whether two places are the same one: repo keeps each in one form, and readPlace gives it. */
export const samePlace = (a: KeyPlace.Place, b: KeyPlace.Place): boolean =>
  JSON.stringify([a.hosts, a.headers.map(headerKey), a.calls?.map(callKey)]) ===
  JSON.stringify([b.hosts, b.headers.map(headerKey), b.calls?.map(callKey)]);
const headerKey = (h: KeyPlace.Header): string => `${h.header} ${h.how}`;
const callKey = (c: KeyPlace.Call): string => `${c.name} ${callText(c)}`;

/** The key as pasted, or what's wrong with it, in words that never repeat it. */
export function readKey(form: FormData): { key: string } | { problem: string } {
  const key = formText(form, "key").trim();
  if (key === "") return { problem: "Paste the key." };
  return key.length <= MAX_KEY && /^[\x21-\x7e]+$/.test(key)
    ? { key }
    : {
        problem:
          "A key goes on one line, with no spaces. One that's a file or several lines can't go to an address.",
      };
}

export function nameProblem(name: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
    return name.length > 128
      ? "A name has at most 128 characters."
      : "Use letters, digits and underscores, and don't start with a digit.";
  if (/^github_/i.test(name)) return "Names that start with GITHUB_ are taken.";
  // The one list repo refuses too (a key's name is a variable in an agent's container).
  const refused = refusedName(name);
  return refused === null
    ? undefined
    : `${refused.charAt(0).toUpperCase()}${refused.slice(1)}.`;
}

/**
 * A refusal about a person's or an organization's key: `refusal`, but for what's said of a repository there. A save
 * names each agent that can't have the key (`errors`); `login` is what an agent's id is called.
 */
export function accountRefusal(
  e: {
    readonly type: string | undefined;
    readonly message: string;
    readonly errors:
      | readonly { readonly field?: string; readonly code: string }[]
      | undefined;
  },
  at: {
    readonly owner: string;
    readonly yours: boolean;
    readonly key: string;
    readonly agent?: string | undefined;
    readonly login: (id: number) => string | undefined;
  },
): KeyProblems {
  const cant = (code: string | undefined, agent: string): string | undefined =>
    code === "agent-stopped"
      ? `${agent} is stopped. Start it again first.`
      : code === "agent-ended"
        ? `${agent} was retired, so it can't use a key.`
        : code === "agent-not-theirs"
          ? `${agent} doesn't answer to ${at.yours ? "you" : at.owner}, so it can't use ${at.yours ? "your" : "its"} keys.`
          : undefined;
  const each = (e.errors ?? []).flatMap((x) => {
    const id = Number(/^agents\.(\d+)$/.exec(x.field ?? "")?.[1]);
    const why = cant(x.code, at.login(id) ?? at.agent ?? "An agent you chose");
    return why === undefined ? [] : [why];
  });
  const agent =
    each.length > 0 ? each.join(" ") : cant(e.type, at.agent ?? "That agent");
  if (agent !== undefined) return { agent };
  switch (e.type) {
    case "keys-full":
      return {
        form: `${at.yours ? "You have" : `${at.owner} has`} 100 keys, which is the most there can be. Remove one first.`,
      };
    case "claude-key":
      return {
        hosts:
          "A key for Claude goes under Claude, at the top of the Keys page.",
      };
    case "not-its-repository":
      return { agent: `Only ${at.owner}'s own repositories can have its key.` };
    default:
      return refusal(e, { repo: at.owner, key: at.key, agent: at.agent });
  }
}

/** The end of a day someone chose (YYYY-MM-DD) in their own zone, as every page says days; null for none chosen. */
export function readUntil(
  day: string,
  now: number,
): { until: number | null } | { problem: string } {
  if (day === "") return { until: null };
  const until = momentOn(day, "23:59:59.999");
  if (until === undefined) return { problem: "Choose a day." };
  return until <= now ? { problem: "That date has passed." } : { until };
}

/** What was chosen for whoever gets a key, when it was saved for nobody yet: the day it ends, and whether it may be passed on. */
export interface KeyLimits {
  /** As the form has it: a day, or empty for none. */
  readonly until: string;
  readonly passOn: boolean;
}

/** Those as the address of the key's page has them, so the form that gives it starts from them; empty where nothing was limited. */
export const limitsQuery = (l: KeyLimits): Record<string, string> => ({
  ...(l.until === "" ? {} : { until: l.until }),
  ...(l.passOn ? {} : { pass: "0" }),
});

/** What an address says of them. A day that's gone by, or isn't one, is none. */
export function limitsIn(q: URLSearchParams, now: number): KeyLimits {
  const until = q.get("until") ?? "";
  return {
    until: "until" in readUntil(until, now) ? until : "",
    passOn: q.get("pass") !== "0",
  };
}

/** Said of them while nobody has the key; undefined where nothing was limited. They're the address's to keep, not the key's, and it says so. */
export function limitsText(l: KeyLimits, day: string): string | undefined {
  const chose = [
    ...(l.until === "" ? [] : [`its last day, ${day}`]),
    ...(l.passOn ? [] : ["that agents below may not use it"]),
  ];
  return chose.length === 0
    ? undefined
    : `Give it from this page now, and the form starts with what you chose: ${chose.join(", and ")}. If you leave first, choose ${chose.length === 1 ? "that" : "those"} again when you give it.`;
}

/** Where a refusal is told, and what the words need. */
export interface RefusalAt {
  /** The repository's full name. */
  readonly repo: string;
  /** The key's name, as typed or as saved. */
  readonly key: string;
  /** The agent's, when one was being given the key. */
  readonly agent?: string | undefined;
}

/**
 * repo's refusal, beside the field it's about. Its messages never repeat a key, so one with no words
 * here is shown as repo says it.
 */
export function refusal(
  e: {
    readonly type: string | undefined;
    readonly message: string;
  },
  at: RefusalAt,
): KeyProblems {
  const agent = at.agent ?? "This agent";
  switch (e.type) {
    case "key-needed":
      return { key: PASTE_FOR_CHANGE };
    case "name-taken":
      return { name: `There's already a key called ${at.key}.` };
    case "keys-full":
      return {
        form: `${at.repo} has 100 keys, which is the most it can have. Remove one first.`,
      };
    case "users-full":
      return {
        agent: `${at.key} has 100 agents, which is the most it can have. Take it from one first.`,
      };
    case "repositories-full":
      return {
        agent: `${e.message}. Take ${at.key} from one first.`,
      };
    case "claude-key":
      return {
        hosts:
          "A key for Claude is a Codespaces secret, ANTHROPIC_API_KEY, rather than one of a repository's keys.",
      };
    case "own-address":
      return { hosts: "githost doesn't send keys to itself." };
    case "agent-stopped":
      return { agent: `${agent} is stopped. Start it again first.` };
    case "agent-no-access":
      return {
        agent: `${agent} can't open ${at.repo}.`,
      };
    case "no-agent":
      return { agent: e.message + "." };
    case "sign-in-needed":
      return {
        form: "Only a person gives or changes a key: not an agent.",
      };
    case "repo-moved":
      return {
        form: `${at.repo} changed hands meanwhile, so nothing was saved.`,
      };
    case "unavailable":
      return {
        form: "This githost isn't set up to keep keys. Whoever runs it can set that up.",
      };
    default: {
      const field = FIELD_OF.get(/^(\w+): /.exec(e.message)?.[1] ?? "");
      return field === undefined
        ? { form: e.message + "." }
        : { [field]: sentence(e.message) };
    }
  }
}

// The codespace secrets an agent's container, or a person's own codespace, starts with (the wiki's Secrets-variables-and-the-instance):
// asked of api's POST /api/runner/secrets as the container's runner (agent-githost.ts callAs: the engine's
// claim for this container alone), opened here with KEYS_PRIVATE_KEYS, and put in the start's environment.
//
// - Each value goes in env under its name, and the name in GITHOST_SECRET_ENV (space-separated, as
//   GITHOST_PASS_ENV), or GITHOST_PERSONS_SECRET_ENV in a person's own codespace (ofPerson), never in GITHOST_PASS_ENV: githostd gives these to processes only and never writes them
//   to a settings file (runner-cloud). Nothing else of a value leaves this module, and no log names one: names only.
// - A held-back secret (the wiki's How-an-agent-uses-a-key-it-never-sees) comes with no box: its stand-in goes in env, made here as a saved key's is
//   (agent-keys.ts keysFor), and its hosts go on the key door, which asks secret-use.ts per request. One that
//   can't be made a stand-in fails closed: neither a value nor a stand-in.
// - Under Remote Control, ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are left out (Remote Control won't start
//   with either set), as auth's answer says it's on.
// - A name lib's one rule refuses (secret-names.ts) is left out, as the store refuses it as a value is set.
// - A box that doesn't open, or one for no scope, is left out and named in the log. A list that can't be had
//   starts the container without secrets: its programs then fail as they would without them, and nothing leaks.
//
// A session may start long after its machine did, so githostd asks again at each launch (ContainerDomain's launch,
// githost/githost#815), by the same rules. What it's answered takes the place of what the machine started with, which
// is only for what runs before any session: the machine's setup, and a person who opens it.
//
// An agent working in a person's own codespace isn't what that machine was started for, so githostd asks for its
// secrets as its session is launched there (forAgent, by agent-egress.ts), and keeps them for that session. A
// held-back one is a stand-in there too, made for that session (held-there.ts).
//
// Subrequests: one, at a start and at each launch.
import { HttpError } from "@githost/lib/http-error";
import { refusedInMachine, secretName } from "@githost/lib/secret-names";
import { openBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";
import * as AgentKeys from "./agent-keys.ts";
import * as ContainerLife from "./container-life.ts";
import type * as HeldThere from "./held-there.ts";
import * as SecretUse from "./secret-use.ts";

/** The names that take Remote Control's place in Claude Code, so a container under it never has them. */
const NOT_UNDER_REMOTE_CONTROL: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
]);

/**
 * Why a secret's name can't be a variable in the container, or null when it can. The third layer, after the
 * store's PUT and githostd: lib's one rule (secret-names.ts: GitHub's, and none a machine reads for
 * something else, but the standard Claude names), and a variable the key door sets for trust (agent-keys.ts
 * TRUST_ENV), whether or not this start has keys. A held-back secret's stand-in keeps its name too.
 */
function refused(name: string): string | null {
  const named = secretName(name);
  if ("refused" in named || named.name !== name) return "not a variable's name";
  if (name in AgentKeys.TRUST_ENV) return "the key door's own";
  return refusedInMachine(name);
}

/** What a box is sealed for: as repo's codespaces.ts boxContext (the engine depends on lib only). */
const boxContext = (scope: string, name: string): string =>
  "codespace-secret " + scope + " " + name;

const SCOPE = /^[ra][1-9]\d*$/;

interface StartSecrets {
  /** Each value by its name, and GITHOST_SECRET_ENV naming them; empty when there are none. */
  readonly env: Readonly<Record<string, string>>;
  readonly secretNames: readonly string[];
  /**
   * The person whose user-level secrets went in, from their scope `a<P>`; null when none did. Whoever else
   * asks to open this machine is refused (container-domain's SECRETS_OF): it holds that person's secrets.
   */
  readonly userOf: number | null;
  /** Which of them are that person's, plain and held back. */
  readonly persons: readonly string[];
  /**
   * As the key door takes them, a stand-in each toward its hosts only: an agent's saved keys first (a person's own
   * codespace has none), then the held-back secrets. A name is there once, and `env` never has it too.
   */
  readonly held: readonly AgentKeys.HeldKey[];
  /** What the agent is told it isn't given (atLaunch). */
  readonly left: readonly Left[];
  /** Where the agent works, as githost says; null: in no one repository, or a person's own codespace. */
  readonly repoId: number | null;
  /** The time zone the agent's clock keeps, as githost says (AgentsSecrets). */
  readonly zone: string | null;
}

const NONE: StartSecrets = {
  env: {},
  secretNames: [],
  userOf: null,
  persons: [],
  held: [],
  left: [],
  repoId: null,
  zone: null,
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One entry of the answer, read with care: anything else is left out. */
interface Entry {
  readonly name: string;
  readonly scope: string;
  readonly level: string;
  readonly box: string | null;
  /** A held-back secret's: its stand-in id, shape and hosts; null for a plain one. */
  readonly standIn: AgentKeys.HeldKey | null;
}

/** A held-back entry's stand-in, read with care: undefined for one of no known form, which is left out. */
function heldOf(name: string, raw: unknown): AgentKeys.HeldKey | undefined {
  if (!isRecord(raw) || typeof raw.secret !== "string") return undefined;
  const where = raw.where;
  const hosts: unknown = isRecord(where) ? where.hosts : undefined;
  if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string"))
    return undefined;
  const [one] = AgentKeys.listedKeys([
    { key: raw.secret, name, shape: raw.shape, hosts },
  ]);
  return one;
}

/** What of an answer is the same for every start. */
interface Read {
  readonly entries: Entry[];
  readonly remoteControl: boolean;
  readonly zone: string | null;
}

function entriesOf(answer: unknown): Read {
  if (!isRecord(answer) || !Array.isArray(answer.secrets))
    throw new Error("/api/runner/secrets: an answer of no known form");
  const entries: Entry[] = [];
  for (const s of answer.secrets) {
    if (
      !isRecord(s) ||
      typeof s.name !== "string" ||
      typeof s.scope !== "string" ||
      (s.box !== null && typeof s.box !== "string")
    )
      continue;
    const held =
      s.standIn === null || s.standIn === undefined
        ? null
        : (heldOf(s.name, s.standIn) ?? "unreadable");
    if (held === "unreadable") continue;
    entries.push({
      name: s.name,
      scope: s.scope,
      level: typeof s.level === "string" ? s.level : "",
      box: s.box,
      standIn: held,
    });
  }
  // Absent or anything but false: on, so the two names are left out rather than kept.
  return {
    entries,
    remoteControl: answer.remoteControl !== false,
    zone: typeof answer.zone === "string" ? answer.zone : null,
  };
}

/**
 * The agent's saved keys in the answer, each with where it works. One that goes only to `elsewhere` (githost's hosts
 * and Claude's, which something else answers: AgentKeys.answeredElsewhere) is `left`.
 */
function savedOf(
  answer: unknown,
  elsewhere: ReadonlySet<string>,
): {
  readonly saved: AgentKeys.HeldKey[];
  readonly left: Left[];
  readonly repoId: number | null;
} {
  if (!isRecord(answer) || !Array.isArray(answer.keys))
    throw new Error("/api/runner/secrets: no keys");
  const repoId =
    typeof answer.repoId === "number" && Number.isSafeInteger(answer.repoId)
      ? answer.repoId
      : null;
  const saved = AgentKeys.listedKeys(answer.keys).map((key) => ({
    ...key,
    hosts: key.hosts.filter((h) => !elsewhere.has(h.toLowerCase())),
    repoId,
  }));
  return {
    repoId,
    saved: saved.filter((key) => key.hosts.length > 0),
    left: saved
      .filter((key) => key.hosts.length === 0)
      .map(({ name }) => ({ name, why: "no-host" })),
  };
}

/** Why a key given to an agent at work isn't in its machine (lib's Inbound.KeyNotSet). */
type NotSet = "next-start" | "name-taken" | "no-room" | "no-host" | "not-given";

/** What became of a key given to an agent at work (ContainerDomain's give): its stand-in, the same each time, or why not. */
type Given =
  | (StandInOf & { readonly standIn: string })
  | { readonly notSet: NotSet };

/**
 * The saved key `id` for an agent at work, as githost lists it at a start, asked for where it works (`settled`).
 * `name` is what it was given as. Throws when githost doesn't answer.
 */
async function oneSaved(
  githost: AgentGithost.Githost,
  of: AgentGithost.MachineOf,
  session: string | null,
  { id, name }: { readonly id: string; readonly name: string },
  settled: HeldThere.Settled,
  elsewhere: ReadonlySet<string>,
): Promise<AgentKeys.HeldKey | NotSet> {
  const had = settled.names[name];
  // A plain secret's, or one held back: its own, whatever becomes of it, until the next start.
  if (had !== undefined && (had === "" || SecretUse.isSecretId(had)))
    return "name-taken";
  const { repoId } = settled;
  const path = "/api/runner/secrets/key";
  const response = await AgentGithost.callAs(githost, of, "POST", path, {
    key: id,
    repoId,
    // Given already, and asked for again: the answer that time may never have reached the machine.
    instead: had === undefined || had === id ? null : had,
    ...(session === null ? {} : { session }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(path + ": " + String(response.status));
  }
  const answer: unknown = await response.json();
  if (!isRecord(answer)) throw new Error(path + ": no answer of a known form");
  const key = AgentKeys.heldOf(answer.key);
  if (key === undefined || key.key !== id || key.name !== name)
    return "not-given";
  if (had !== undefined && had !== id && answer.kept !== false)
    return "name-taken";
  const hosts = key.hosts.filter((h) => !elsewhere.has(h.toLowerCase()));
  return hosts.length === 0 ? "no-host" : { ...key, hosts, repoId };
}

/**
 * Those of `held` with no stand-in in `standIns`, and why: a saved key had no room, and a held-back secret couldn't
 * be set up. Undefined when no stand-in could be made at all.
 */
const unheldOf = (
  held: readonly AgentKeys.HeldKey[],
  standIns: Readonly<Record<string, string>> | undefined,
): Left[] =>
  held
    .filter(({ name }) => standIns === undefined || !(name in standIns))
    .map(({ key, name }) => ({
      name,
      why:
        standIns === undefined || SecretUse.isSecretId(key)
          ? "held-back"
          : "too-many",
    }));

/** Whether a secret of `name` can't go in as a variable, for its name or for Remote Control. */
const kept = (name: string, remoteControl: boolean): boolean =>
  refused(name) !== null ||
  (remoteControl && NOT_UNDER_REMOTE_CONTROL.has(name));

/** A plain secret's value; undefined for one that can't go in: no box, no scope, or one that doesn't open. */
const opened = async (e: Entry, opens: string): Promise<string | undefined> =>
  e.box === null || !SCOPE.test(e.scope)
    ? undefined
    : await openBox(opens, boxContext(e.scope, e.name), e.box);

const unreadable = (names: readonly string[]): Left[] =>
  names.map((name) => ({ name, why: "unreadable" }));

/** What an agent's session is given as it's launched, as githostd asks for it (agent-egress.ts). */
interface AgentsSecrets {
  /** Each value by its name; a held-back one's stand-in. */
  readonly secrets: Readonly<Record<string, string>>;
  /**
   * Chosen for it, and not given there: each with why, as api says it, `unreadable` when it can't be opened or set, or
   * `held-back` when there's no stand-in for it.
   */
  readonly left: readonly Left[];
  /** Which of `secrets` are stand-ins. */
  readonly standIns: readonly StandInOf[];
  /** The time zone its session's clock keeps, its owner's (githost#864); null: not known, so it stays the machine's. */
  readonly zone: string | null;
}

/** Why an agent's couldn't be read at a launch, as an answer: an error's status is lost between objects. */
interface Unread {
  readonly unread: {
    /** Refused: asking again won't change it. */
    readonly final: boolean;
    readonly message: string;
  };
}

/** A stand-in an agent is given, which it's told of: its variable, and the hosts where the real one goes in its place. */
interface StandInOf {
  readonly name: string;
  readonly hosts: readonly string[];
}

/** Those of `held` with a stand-in in `made`. */
const standInsOf = (
  held: readonly AgentKeys.HeldKey[],
  made: Readonly<Record<string, string>>,
): StandInOf[] =>
  held
    .filter(({ name }) => name in made)
    .map(({ name, hosts }) => ({ name, hosts }));

/** One it isn't given, and why; `repo`: where its goal would bring it. */
interface Left {
  readonly name: string;
  readonly why: string;
  readonly repo?: string;
}

/** api's `left`, read with care: anything else in it is left out. */
const leftOf = (raw: readonly unknown[]): Left[] =>
  raw.flatMap((l) =>
    isRecord(l) && typeof l.name === "string" && typeof l.why === "string"
      ? [
          {
            name: l.name,
            why: l.why,
            ...(typeof l.repo === "string" ? { repo: l.repo } : {}),
          },
        ]
      : [],
  );

/**
 * The secrets of the agent whose session it is, in a person's own codespace. The codespace's githostd keeps them for
 * that session alone. Throws as githost refused, or a 503 when it didn't answer: the agent's start fails then, as in
 * a container of its own, since nothing would say they're missing.
 */
async function forAgent(
  githost: AgentGithost.Githost,
  of: AgentGithost.CodespaceOf,
  session: string,
  opens: string | undefined,
  /** Hosts no saved key goes to (savedOf). */
  elsewhere: ReadonlySet<string>,
  /** The codespace's own object makes the stand-ins: each by its secret's name, and none for one it can't. */
  hold: (
    held: readonly AgentKeys.HeldKey[],
    /** The plain secrets it's given beside them, by name, and where it works. */
    plain: readonly string[],
    repoId: number | null,
  ) => Promise<Readonly<Record<string, string>>>,
): Promise<AgentsSecrets> {
  if (opens === undefined || opens.trim() === "")
    return { secrets: {}, left: [], standIns: [], zone: null };
  const unread = (status: number, said: string): HttpError =>
    new HttpError({
      status,
      type: "secrets-unread",
      message: "its secrets couldn't be read: githost " + said,
    });
  let response: Response;
  try {
    response = await AgentGithost.callAs(
      githost,
      of,
      "POST",
      "/api/runner/secrets",
      { session },
    );
  } catch {
    throw unread(503, "didn't answer");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw unread(
      response.status >= 400 && response.status < 500 ? response.status : 503,
      "answered " + String(response.status),
    );
  }
  let read: Read;
  let notGiven: readonly unknown[];
  let keys: ReturnType<typeof savedOf>;
  try {
    const answer: unknown = await response.json();
    // An answer without it is one it can't read, and what the agent isn't given would go unsaid.
    if (!isRecord(answer) || !Array.isArray(answer.left))
      throw new Error("no left");
    notGiven = answer.left;
    read = entriesOf(answer);
    keys = savedOf(answer, elsewhere);
  } catch {
    throw unread(503, "gave an answer of no known form");
  }
  const secrets: Record<string, string> = {};
  const unopened: string[] = [];
  // In one call to `hold`, since a session's next one replaces what it had. A saved key keeps its name.
  const held: AgentKeys.HeldKey[] = [...keys.saved];
  const names = new Set(held.map((key) => key.name));
  for (const e of read.entries) {
    if (names.has(e.name)) continue;
    const goesIn = !kept(e.name, read.remoteControl);
    if (e.standIn !== null && goesIn && SCOPE.test(e.scope)) {
      held.push(e.standIn);
      continue;
    }
    const value =
      e.standIn === null && goesIn ? await opened(e, opens) : undefined;
    if (value === undefined) unopened.push(e.name);
    else secrets[e.name] = value;
  }
  if (unopened.length > 0)
    console.log(
      "codespace-secrets: left out of session " +
        session +
        " in " +
        JSON.stringify(AgentGithost.saidOf(of)) +
        ": " +
        unopened.join(" "),
    );
  // Called with none held too: a key given to it later is set beside what's noted now.
  const standIns = await hold(held, Object.keys(secrets), keys.repoId);
  for (const { name } of held) {
    const standIn = standIns[name];
    if (standIn !== undefined) secrets[name] = standIn;
  }
  return {
    secrets,
    zone: read.zone,
    standIns: standInsOf(held, standIns),
    left: [
      ...leftOf(notGiven),
      ...keys.left,
      ...unreadable(unopened),
      ...unheldOf(held, standIns),
    ],
  };
}

/** The secrets of the start, opened. */
async function forStart(
  githost: AgentGithost.Githost,
  of: AgentGithost.MachineOf,
  opens: string | undefined,
  /** Hosts no saved key goes to (savedOf). */
  elsewhere: ReadonlySet<string>,
): Promise<StartSecrets> {
  if (opens === undefined || opens.trim() === "") return NONE;
  let read: Read;
  let notGiven: Left[];
  let keys: ReturnType<typeof savedOf>;
  try {
    const response = await AgentGithost.callAs(
      githost,
      of,
      "POST",
      "/api/runner/secrets",
    );
    if (!response.ok) {
      await response.body?.cancel();
      // Refused: the agent may not have them (revoked, say), and asking again won't change that.
      throw new ContainerLife.StartRefused(
        "its secrets couldn't be read: githost answered " +
          String(response.status),
        "secrets-unread",
        response.status >= 400 && response.status < 500,
      );
    }
    const answer: unknown = await response.json();
    read = entriesOf(answer);
    // An answer without them is one it can't read: asked again, since nothing would say a key is missing.
    keys =
      "agentId" in of
        ? savedOf(answer, elsewhere)
        : { saved: [], left: [], repoId: null };
    if (!isRecord(answer) || !Array.isArray(answer.left))
      throw new Error("/api/runner/secrets: nothing of what it isn't given");
    notGiven = leftOf(answer.left);
  } catch (error) {
    if (error instanceof ContainerLife.StartRefused) throw error;
    // Not answered, or not understood: asked again, it may be. The start never goes on without them,
    // since its person chose them for it and nothing would say they're missing (githost#712).
    throw new ContainerLife.StartRefused(
      "its secrets couldn't be read: " +
        (error instanceof Error ? error.message : "githost didn't answer"),
      "secrets-unread",
      false,
    );
  }
  const env: Record<string, string> = {};
  const left: string[] = [];
  // A saved key keeps its name.
  const held: AgentKeys.HeldKey[] = [...keys.saved];
  const names = new Set(held.map((key) => key.name));
  let userOf: number | null = null;
  const persons: string[] = [];
  for (const e of read.entries) {
    if (names.has(e.name)) continue;
    if (
      e.standIn !== null &&
      SCOPE.test(e.scope) &&
      !kept(e.name, read.remoteControl)
    ) {
      held.push(e.standIn);
      // A machine holding a person's held-back secret holds a way to use it: it opens for that person alone.
      if (e.level === "user") {
        userOf = Number(e.scope.slice(1));
        persons.push(e.name);
      }
      continue;
    }
    const value =
      e.standIn !== null || kept(e.name, read.remoteControl)
        ? undefined
        : await opened(e, opens);
    if (value === undefined) {
      left.push(e.name);
      continue;
    }
    env[e.name] = value;
    // A box opens only for its own scope, so a user-level one that opened is that person's.
    if (e.level === "user") {
      userOf = Number(e.scope.slice(1));
      persons.push(e.name);
    }
  }
  if (left.length > 0)
    console.log(
      "codespace-secrets: left out of the start of " +
        JSON.stringify(AgentGithost.saidOf(of)) +
        ": " +
        left.join(" "),
    );
  const secretNames = Object.keys(env).sort();
  const told = [...notGiven, ...keys.left, ...unreadable(left)];
  return secretNames.length === 0 && held.length === 0 && told.length === 0
    ? { ...NONE, repoId: keys.repoId, zone: read.zone }
    : {
        zone: read.zone,
        repoId: keys.repoId,
        env:
          secretNames.length === 0
            ? {}
            : { ...env, GITHOST_SECRET_ENV: secretNames.join(" ") },
        secretNames,
        userOf,
        persons,
        held,
        left: told,
      };
}

/**
 * `secrets` without its person's own, each named to the agent: for a machine that's up and can't take them in
 * (MachineDoor.mayBring). It has them at its next start.
 */
function withoutPersons(secrets: StartSecrets): StartSecrets {
  const gone = new Set(secrets.persons);
  return {
    ...secrets,
    secretNames: secrets.secretNames.filter((name) => !gone.has(name)),
    held: secrets.held.filter(({ name }) => !gone.has(name)),
    userOf: null,
    persons: [],
    left: [
      ...secrets.left,
      ...secrets.persons.map((name) => ({ name, why: "opened" })),
    ],
  };
}

/** `secrets`, also naming those `made` has no stand-in for: undefined when none could be made (unheldOf). */
const naming = (
  secrets: StartSecrets,
  made: AgentKeys.AgentKeys | undefined,
): StartSecrets => ({
  ...secrets,
  left: [...secrets.left, ...unheldOf(secrets.held, made?.env)],
});

/**
 * What an agent's own machine has for it, by name: each secret's value, and the stand-ins in `made`. A stand-in keeps
 * its name, so the value of a secret called the same never goes in. What makes programs trust the key door isn't its
 * secret, and is the machine's from its start.
 */
function valuesOf(
  secrets: StartSecrets,
  made: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const name of secrets.secretNames) {
    const value = secrets.env[name];
    if (value !== undefined) values[name] = value;
  }
  for (const [name, standIn] of Object.entries(made))
    if (!(name in AgentKeys.TRUST_ENV)) values[name] = standIn;
  return values;
}

/** `valuesOf`, as an agent's own machine starts with them: named in GITHOST_SECRET_ENV. None adds nothing. */
function ofAgent(
  secrets: StartSecrets,
  made: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const values = valuesOf(secrets, made);
  const names = Object.keys(values).sort();
  return names.length === 0
    ? {}
    : { ...values, GITHOST_SECRET_ENV: names.join(" ") };
}

/** The same as its session is launched there, which is what it has from then on (githost/githost#815). */
const atLaunch = (
  secrets: StartSecrets,
  made: Readonly<Record<string, string>>,
): AgentsSecrets => ({
  secrets: valuesOf(secrets, made),
  left: secrets.left,
  standIns: standInsOf(secrets.held, made),
  zone: secrets.zone,
});

/**
 * What a person's own codespace starts with: theirs, named in GITHOST_PERSONS_SECRET_ENV and never in
 * GITHOST_SECRET_ENV, whose secrets githostd gives an agent's session. A githostd from before that name, which a
 * codespace woken from an older disk can run, gives them to nobody. A stand-in is named there too, since
 * githostd passes GITHOST_PASS_ENV on to every agent's session. What makes programs trust the key door goes to all,
 * whether or not its person holds any back (agent-start.ts codespaceStart).
 */
function ofPerson(
  secrets: StartSecrets,
  heldBack: AgentKeys.AgentKeys,
): Readonly<Record<string, string>> {
  const standIns = Object.entries(heldBack.env).filter(
    ([name]) => !(name in AgentKeys.TRUST_ENV),
  );
  const env: Record<string, string> = {};
  for (const name of secrets.secretNames) {
    const value = secrets.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, standIn] of standIns) env[name] = standIn;
  const names = Object.keys(env).sort();
  return names.length === 0
    ? {}
    : { ...env, GITHOST_PERSONS_SECRET_ENV: names.join(" ") };
}

export type { AgentsSecrets, Given, StartSecrets, Unread };
export {
  NONE,
  NOT_UNDER_REMOTE_CONTROL,
  atLaunch,
  ofAgent,
  ofPerson,
  boxContext,
  forAgent,
  forStart,
  naming,
  oneSaved,
  withoutPersons,
};

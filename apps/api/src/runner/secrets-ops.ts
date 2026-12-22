// POST /api/runner/secrets: the codespace secrets an agent's container start gets (the wiki's
// Secrets-variables-and-the-instance), on the engine's claim for
// that container alone, as the engine asks it in ContainerDomain's options().
//
// The agent, the person it answers to (P), its goal's repository (R) and Remote Control come only from auth,
// at the agent's owner (POST /runner/start-secrets, which reads the agent: 1), never from the engine or the
// container. Then R from the directory (1), and R's Repo (1): R counts only if the agent may write it as it
// stands. Then the keys objects of P (user secrets), of R's owner when it's an organization, and of R (1
// each), on api's own `codespaces-start` claim for the agent. At most 6, and 26 for what the goal doesn't settle.
//
// An agent whose goal names no repository it may write in still has what was chosen for it (secrets-reach.ts,
// githost#755), and is told by name what it doesn't.
//
// A person's own codespace (githost/program#474) gets their Codespaces secrets the same way, as its terminals are
// theirs: whichever of their agents a secret is for, and its repository's and organization's where they may write
// there. Auth names the person and the repository from the codespace's record (POST /codespaces/start-secrets), and
// keeps which of the organization's it's given before they are (POST /codespaces/org-secrets, 1): at most 7. The
// names Claude Code signs in with are left out: it would use one in place of the sign-in its person makes there,
// and a codespace's agents work on that sign-in.
//
// An agent working in one has its own secrets, as in its own container (forAgent): auth says whose it is and what
// its session is at (POST /codespaces/agent-secrets, 1), and the rest is the container start's. A held-back one has a
// stand-in for that session alone, and each use of it asks all of this again (useSecret with `agent`), so it ends
// with the session, the agent or its person's access. What it can't use there is named in `left`, so githostd tells
// it: a repository's or an organization's of an owner other than the codespace's repository's, since who may write to
// theirs is that owner's choice, and whose setup runs beside their secret would not be. The person's own
// repositories' go to any codespace of theirs. With the runner's own word (1) and the session's agent (1): at most 9,
// and the same 26.
//
// GitHub's precedence: a repository's secret over an organization's over a user's, each name once. A secret
// with "where it may go" carries no box: its value goes only through the key door, never in the environment.
// Each box is answered with the scope it's sealed for, which the engine names when it opens it.
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as RunnerClient from "@githost/auth/runner-client";
import type * as Runner from "@githost/auth/runner";
import {
  repoByName,
  reposByIds,
  type DirectoryRepo,
  type Reads,
} from "@githost/directory/read";
import * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import * as KeyPlace from "@githost/lib/key-place";
import { STANDARD_NAMES } from "@githost/lib/secret-names";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import * as SecretsReach from "./secrets-reach.ts";
import * as StartKeys from "./start-keys.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

type Level = "user" | "organization" | "repository";

/** One secret as a start gets it. */
interface StartSecret {
  readonly name: string;
  readonly level: Level;
  /** The keys object it's kept in, `r<id>` or `a<id>`: what its box is sealed for. */
  readonly scope: string;
  /** Sealed to the engine; null when it has a place. */
  readonly box: string | null;
  /**
   * A held-back secret: no box, and the engine puts a stand-in in its place, of `shape`, with its hosts on the
   * key door, which asks POST /api/runner/secrets/use for `secret` (`<scope>:<NAME>`) per request.
   */
  readonly standIn: {
    readonly secret: string;
    readonly where: KeyPlace.Place;
    readonly shape: Codespaces.StandInShape;
  } | null;
}

interface StartSecretsAnswer {
  readonly secrets: readonly StartSecret[];
  readonly more: boolean;
  /** The saved keys an agent has (start-keys.ts), each for a stand-in; none for a person's own codespace. */
  readonly keys: readonly StartKeys.StartKey[];
  /**
   * The repository the agent works in, settled here: the engine keeps it beside each stand-in and says it at each use.
   * Null: none, so an organization's key given to a repository isn't among them.
   */
  readonly repoId: number | null;
  /** What an agent is told it isn't given; none for a person's own codespace. */
  readonly left: readonly LeftSecret[];
  /** Its Remote Control is on, as auth read it at the agent: the engine leaves Anthropic's two names out. */
  readonly remoteControl: boolean;
  /** The time zone its session's clock keeps, its owner's as auth has it; null: not known, or a person's own codespace. */
  readonly zone: string | null;
}

/** A secret an agent isn't given, and why: at any start (secrets-reach.ts), or in a person's codespace. */
type LeftSecret =
  | SecretsReach.Left
  | { readonly name: string; readonly why: "other-owner" };

/** One agent's session in a person's own codespace, as the codespace's queue has it. */
interface AgentThere {
  readonly codespace: string;
  readonly agentId: number;
  readonly session: string;
}

interface SecretsCall {
  readonly env: Bindings;
  /** The request's one Reads of the directory, made where it starts (@githost/directory/read). */
  readonly directory: Reads;
  readonly access: {
    readonly AccountDomain: Bindings["AccountDomain"];
    readonly token: string;
  };
  readonly ref: { readonly accountId: number };
  /** The person's own codespace the call is for, by its runner's id; null: an agent's container. */
  readonly codespace: string | null;
}

/** Each level's answer, a name once, the nearer level first. */
function merged(
  levels: readonly {
    readonly level: Level;
    readonly scope: Codespaces.Scope;
    readonly answer: Codespaces.StartAnswer;
  }[],
): StartSecret[] {
  const out = new Map<string, StartSecret>();
  for (const { level, scope, answer } of levels)
    for (const s of answer.secrets) {
      if (out.has(s.name)) continue;
      const name = Codespaces.scopeName(scope);
      out.set(s.name, {
        name: s.name,
        level,
        // What its box opens for: another repository's level, for a secret a restore brought back.
        scope: s.sealedAs ?? name,
        box: s.place === null ? s.box : null,
        standIn:
          s.place === null
            ? null
            : {
                secret: name + ":" + s.name,
                where: s.place,
                shape: s.shape,
              },
      });
    }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What a start's secrets are resolved from: auth's word on the agent, its repository if it may write it, the levels. */
interface Resolved {
  readonly remoteControl: boolean;
  readonly keys: CodespacesClient.Access;
  readonly query: Codespaces.StartQuery;
  /** Other repositories its person's own secrets may be chosen for: theirs alone (queryAt). */
  readonly alsoIn: readonly number[];
  /** Whose secrets go with the start: its goal's repository, or the one it may write in when there's just one. */
  readonly repo: DirectoryRepo | undefined;
  /** What secrets-reach.ts found that it isn't given. */
  readonly several: readonly DirectoryRepo[];
  readonly left: readonly SecretsReach.Left[];
  readonly elsewhere: readonly SecretsReach.Elsewhere[];
  /** Nearest first: the repository's, its organization's, the person's. */
  readonly scopes: readonly { level: Level; scope: Codespaces.Scope }[];
  readonly start: For;
}

/** Who a start is for, as auth says, and the repository it's at. */
interface For {
  /** The account whose write access counts, and which api's claim is for: the agent, or the codespace's person. */
  readonly accountId: number;
  readonly ownerId: number | null;
  readonly chain: readonly number[];
  readonly personId: number;
  readonly repo: DirectoryRepo | undefined;
  readonly remoteControl: boolean;
  /** The time zone the agent's clock keeps (Runner.StartSecrets); null for a person, whose terminals say theirs. */
  readonly zone: string | null;
  /** Which of a person's secrets apply: those for this agent, or, to the person themself, every one. */
  readonly whose: Pick<Codespaces.StartQuery, "agentId" | "person">;
}

/** auth (1), and the directory (1) for the repository; undefined: this start gets none. */
async function forWhom(call: SecretsCall): Promise<For | undefined> {
  if (call.codespace !== null) {
    const start = await CodespaceClient.startSecrets(
      call.access,
      call.ref,
      call.codespace,
    );
    if (start === null) return undefined;
    const { personId, repoId } = start;
    return {
      accountId: personId,
      ownerId: null,
      chain: [],
      personId,
      repo:
        repoId === null
          ? undefined
          : (await reposByIds(call.directory, [repoId])).get(repoId),
      remoteControl: false,
      zone: null,
      whose: { person: true },
    };
  }
  const start: Runner.StartSecrets = await RunnerClient.startSecrets(
    call.access,
    call.ref,
  );
  return await agentsStart(call, start);
}

/** What an agent's start is resolved from, as auth says of it: the directory (1) for its goal's repository. */
async function agentsStart(
  call: SecretsCall,
  start: Runner.StartSecrets,
): Promise<For> {
  const [owner, name, ...rest] = (start.repo ?? "").split("/");
  const named =
    owner !== undefined && name !== undefined && rest.length === 0
      ? await repoByName(call.directory, owner, name)
      : undefined;
  return {
    accountId: start.agentId,
    ownerId: start.ownerId,
    chain: start.chain,
    personId: start.personId,
    repo: named,
    remoteControl: start.remoteControl,
    zone: start.zone,
    // A person's own secrets say which of their agents use them (access.md §5); the agent is auth's word.
    whose: { agentId: start.agentId },
  };
}

/** forWhom (2), then resolveFor; undefined: this start gets none. */
async function resolve(
  call: SecretsCall,
  use?: Use,
): Promise<Resolved | undefined> {
  const start = await forWhom(call);
  return start === undefined ? undefined : await resolveFor(call, start, use);
}

/** The one held-back secret the key door asks about: its level (scopeName) and its name. */
interface Use {
  readonly scope: string;
  readonly name: string;
}

/**
 * Which levels apply to a start, and on what claim: R's Repo (1), then for an agent what its goal's repository
 * doesn't settle (secrets-reach.ts, at most 26; for one use, at most 16).
 */
async function resolveFor(
  call: SecretsCall,
  start: For,
  use?: Use,
): Promise<Resolved> {
  const { env } = call;
  const named = start.repo;
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "codespaces-start",
      acting: { kind: "for", id: start.accountId },
      rid: crypto.randomUUID(),
    },
    Date.now(),
  );
  const keys: CodespacesClient.Access = { KeysDomain: env.KeysDomain, token };
  // A goal can name any repository. Its secrets, and its organization's, go only to an agent that may write
  // it as it stands, as GitHub gives them only to codespaces of those with write access.
  const write =
    named === undefined
      ? undefined
      : await CodespacesRepo.mayWrite(
          { RepoDomain: env.RepoDomain, token },
          named.id,
          { ownerId: start.ownerId, chain: start.chain },
        );
  const goal = write?.may === true ? named : undefined;
  const { agentId } = start.whose;
  const persons = Codespaces.scopeName({
    kind: "account",
    accountId: start.personId,
  });
  // The person themself has every one for the repository, and a goal's repository settles its own level's.
  const reach =
    typeof agentId !== "number" ||
    start.ownerId === null ||
    (goal !== undefined && use !== undefined && use.scope !== persons)
      ? SecretsReach.NONE
      : await SecretsReach.of(
          { env, directory: call.directory, token },
          {
            agentId,
            homeId: start.ownerId,
            chain: start.chain,
            personId: start.personId,
          },
          goal,
          use?.name ?? null,
        );
  const repo = goal ?? reach.only?.repo;
  const query: Codespaces.StartQuery = {
    repoId: repo?.id ?? null,
    private:
      goal === undefined
        ? reach.only?.private === true
        : write?.may === true && write.private,
    ...start.whose,
  };
  const scopes: { level: Level; scope: Codespaces.Scope }[] = [];
  if (repo !== undefined) {
    scopes.push({
      level: "repository",
      scope: { kind: "repository", repoId: repo.id },
    });
    if (repo.ownerType === "Organization")
      scopes.push({
        level: "organization",
        scope: { kind: "account", accountId: repo.ownerId },
      });
  }
  // The person's own: with no repository, only those set for every repository ("all").
  scopes.push({
    level: "user",
    scope: { kind: "account", accountId: start.personId },
  });
  return {
    remoteControl: start.remoteControl,
    keys,
    query,
    alsoIn: reach.alsoIn,
    scopes,
    repo,
    several: reach.several,
    left: reach.left,
    elsewhere: reach.elsewhere,
    start,
  };
}

/**
 * What a level is asked. Only the person's hears of the other repositories: an organization's secret chosen for one of
 * those isn't for work in this one.
 */
const queryAt = (resolved: Resolved, level: Level): Codespaces.StartQuery =>
  level === "user" && resolved.alsoIn.length > 0
    ? { ...resolved.query, alsoIn: resolved.alsoIn }
    : resolved.query;

/** Each level's keys object (1 each, at most 3), and what they give between them. */
async function askLevels(resolved: Resolved): Promise<StartSecret[]> {
  const { keys, scopes } = resolved;
  return merged(
    await Promise.all(
      scopes.map(async ({ level, scope }) => ({
        level,
        scope,
        answer: await CodespacesClient.forStart(
          keys,
          scope,
          queryAt(resolved, level),
        ),
      })),
    ),
  );
}

/** An agent's saved keys at this start (start-keys.ts, at most 19); a person's own codespace has none. */
async function askKeys(
  call: SecretsCall,
  { start, repo, several }: Resolved,
): Promise<Awaited<ReturnType<typeof StartKeys.of>>> {
  const { ownerId, personId, whose } = start;
  return typeof whose.agentId !== "number" || ownerId === null
    ? { keys: [], left: [] }
    : await StartKeys.of(call.env, {
        agentId: whose.agentId,
        homeId: ownerId,
        personId,
        repo,
        several,
      });
}

async function startSecrets(call: SecretsCall): Promise<StartSecretsAnswer> {
  const resolved = await resolve(call);
  if (resolved === undefined)
    return {
      secrets: [],
      keys: [],
      repoId: null,
      left: [],
      more: false,
      remoteControl: false,
      zone: null,
    };
  const { remoteControl } = resolved;
  const [secrets, saved] = await Promise.all([
    askLevels(resolved),
    askKeys(call, resolved),
  ]);
  return {
    keys: saved.keys,
    repoId: resolved.repo?.id ?? null,
    secrets:
      call.codespace === null
        ? secrets
        : await forCodespace(call, call.codespace, secrets),
    left: [
      ...resolved.left,
      ...resolved.elsewhere.map(SecretsReach.withGoalThere),
      ...saved.left,
    ],
    more: false,
    remoteControl,
    zone: resolved.start.zone,
  };
}

/** An agent's session in a person's own codespace, as it stands now, and whose secrets may be used there. */
interface There {
  readonly resolved: Resolved;
  /** Whether secrets of `owner`'s repository or organization may be used there. */
  readonly mayGive: (owner: number | undefined) => boolean;
}

/** auth (1), then what the session's agent works on (agentsStart 1, resolveFor); undefined as forAgent. */
async function resolveThere(
  call: SecretsCall,
  agent: AgentThere,
  use?: Use,
): Promise<There | undefined> {
  const start = await CodespaceClient.agentSecrets(
    call.access,
    call.ref,
    agent.codespace,
    agent,
  );
  if (start === null) return undefined;
  return {
    resolved: await resolveFor(call, await agentsStart(call, start), use),
    mayGive: (owner) => owner === start.personId || owner === start.repoOwnerId,
  };
}

/**
 * What an agent's session in a person's own codespace is given: auth (1), the directory (1), the repository's Repo
 * (1), its levels (at most 3), and auth again to keep which are the organization's (1). undefined: none is for that
 * session there, because it isn't the agent's live one or its person may not be in the codespace now.
 */
async function forAgent(
  call: SecretsCall,
  agent: AgentThere,
): Promise<StartSecretsAnswer | undefined> {
  const there = await resolveThere(call, agent);
  if (there === undefined) return undefined;
  const { resolved, mayGive } = there;
  const theirsToGive = mayGive(resolved.repo?.ownerId);
  const usable: StartSecret[] = [];
  // A goal there would bring only what may be used here.
  const [secrets, saved] = await Promise.all([
    askLevels(resolved),
    askKeys(call, resolved),
  ]);
  const left: LeftSecret[] = [
    ...resolved.left,
    ...resolved.elsewhere
      .filter((e) => mayGive(e.ownerId))
      .map(SecretsReach.withGoalThere),
  ].filter((l) => !STANDARD_NAMES.has(l.name));
  for (const s of secrets) {
    if (STANDARD_NAMES.has(s.name)) continue;
    if (s.level !== "user" && !theirsToGive)
      left.push({ name: s.name, why: "other-owner" });
    else usable.push(s);
  }
  // Whose key each is decides the same: a repository's by its owner now.
  const owners = await ownersOf(call.directory, saved.keys);
  const keys = saved.keys.filter((key) => {
    const may = mayGive(owners(key.scope));
    if (!may) left.push({ name: key.name, why: "other-owner" });
    return may;
  });
  const ownersBy = new Map(
    [resolved.repo ?? [], resolved.several]
      .flat()
      .map((r) => [r.owner + "/" + r.name, r.ownerId]),
  );
  left.push(
    ...saved.left.filter(
      (l) => l.why !== "goal" || mayGive(ownersBy.get(l.repo)),
    ),
  );
  return {
    secrets: await forCodespace(call, agent.codespace, usable),
    keys,
    repoId: resolved.repo?.id ?? null,
    left,
    more: false,
    remoteControl: resolved.remoteControl,
    zone: resolved.start.zone,
  };
}

/** Whose the keys of each scope are, `r12` or `a5`: the directory (1) for the repositories. */
async function ownersOf(
  directory: Reads,
  keys: readonly { readonly scope: string }[],
): Promise<(scope: string) => number | undefined> {
  const repoIds = [
    ...new Set(
      keys.flatMap(({ scope }) =>
        scope.startsWith("r") ? [Number(scope.slice(1))] : [],
      ),
    ),
  ];
  const repos =
    repoIds.length === 0
      ? new Map<number, DirectoryRepo>()
      : await reposByIds(directory, repoIds);
  return (scope) => {
    const id = Number(scope.slice(1));
    return scope.startsWith("a") ? id : repos.get(id)?.ownerId;
  };
}

interface KeyUseThere {
  readonly repoId: number | null;
  /** One use, its key's plain id: the keys object reads the rest of it. */
  readonly use: { readonly key: string } & Readonly<Record<string, unknown>>;
}

/**
 * POST /api/runner/session-keys/use: may an agent's session in a person's own codespace use a saved key for this request
 * now. What forAgent asks first is asked again: that it's the agent's live session there (auth 1), and that the key is
 * of the codespace's person or its repository's owner (the directory 1, for a repository's). Then the key's object
 * judges it as from the agent's own container (1), on api's claim for the agent.
 */
async function useKeyThere(
  call: SecretsCall,
  agent: AgentThere,
  { repoId, use }: KeyUseThere,
): Promise<Keys.UseVerdict> {
  const id = KeyPlace.parseKeyId(use.key);
  if (id === undefined) return { may: false, message: "no such key" };
  const start = await CodespaceClient.agentSecrets(
    call.access,
    call.ref,
    agent.codespace,
    agent,
  );
  if (start === null)
    return {
      may: false,
      message:
        "this key is only for an agent's session while it works in this codespace, and that one doesn't anymore",
    };
  const owner = (await ownersOf(call.directory, [id]))(id.scope);
  if (owner !== start.personId && owner !== start.repoOwnerId)
    return {
      may: false,
      message:
        "this key's owner isn't this codespace's repository's, so it can't be used here",
    };
  const { answers } = await KeysClient.use(
    {
      KeysDomain: call.env.KeysDomain,
      token: await StartKeys.keyClaim(call.env, start.agentId),
    },
    id.scope.startsWith("r")
      ? { repoId: Number(id.scope.slice(1)) }
      : { accountId: Number(id.scope.slice(1)) },
    { uses: [use], repoId, homeId: start.ownerId },
  );
  const [answer] = answers;
  if (answer === undefined) throw new Error("keys/use: no answer for a use");
  return answer;
}

/** A key the agent was just given, as the engine asks whether its running machine may have it. */
interface KeyQuestion {
  readonly key: string;
  /** Where the agent works, as githost said at the start and the engine kept. */
  readonly repoId: number | null;
  /** The key its machine has under that name already, if it has one. */
  readonly instead: string | null;
}

interface KeyThere {
  /** null: it isn't the agent's to use there. */
  readonly key: StartKeys.StartKey | null;
  /** `instead` is still the agent's, so it stays. */
  readonly kept: boolean;
}

/**
 * POST /api/runner/secrets/key: may an agent at work have this one saved key where it's working, by the rules its next
 * start would go by. auth (1) for whose it is, in a person's own codespace whose the key is (the directory, 1), and
 * the key's object (1), with the other key's, when that's another (1). Never a value, nor leave to use one.
 */
async function keyThere(
  call: SecretsCall,
  agent: AgentThere | undefined,
  { key, repoId, instead }: KeyQuestion,
): Promise<KeyThere> {
  const none: KeyThere = { key: null, kept: false };
  const id = KeyPlace.parseKeyId(key);
  if (id === undefined) return none;
  const there =
    agent === undefined
      ? undefined
      : await CodespaceClient.agentSecrets(
          call.access,
          call.ref,
          agent.codespace,
          agent,
        );
  if (there === null) return none;
  const start =
    there ?? (await RunnerClient.startSecrets(call.access, call.ref));
  if (there !== undefined) {
    const owner = (await ownersOf(call.directory, [id]))(id.scope);
    if (owner !== there.personId && owner !== there.repoOwnerId) return none;
  }
  const keys: KeysClient.Access = {
    KeysDomain: call.env.KeysDomain,
    token: await StartKeys.keyClaim(call.env, start.agentId),
  };
  const heldAt = async (scope: string): Promise<readonly Keys.Held[]> => {
    const at = Number(scope.slice(1));
    const { keys: held } = await (scope.startsWith("r")
      ? KeysClient.held(keys, { repoId: at })
      : KeysClient.held(
          keys,
          { accountId: at },
          { repoId, homeId: start.ownerId, among: [] },
        ));
    return held;
  };
  const here = await heldAt(id.scope);
  const found = here.find((held) => held.key === key);
  const other = instead === null ? undefined : KeyPlace.parseKeyId(instead);
  return {
    key: found === undefined ? null : { ...found, scope: id.scope },
    kept:
      found !== undefined &&
      other !== undefined &&
      (other.scope === id.scope ? here : await heldAt(other.scope)).some(
        (held) => held.key === instead,
      ),
  };
}

/** What a person's own codespace is given of `secrets`: auth keeps first which are the organization's (1). */
async function forCodespace(
  call: SecretsCall,
  codespace: string,
  secrets: readonly StartSecret[],
): Promise<readonly StartSecret[]> {
  const given = secrets.filter((s) => !STANDARD_NAMES.has(s.name));
  const ofOrg = given.filter((s) => s.level === "organization");
  if (ofOrg.length === 0) return given;
  const may = await CodespaceClient.giveOrgSecrets(
    call.access,
    call.ref,
    codespace,
    ofOrg.map((s) => s.name),
  );
  return may ? given : [];
}

/** The key door's question about one held-back secret: its stand-in's id, `<scope>:<NAME>`. */
interface UseQuestion {
  readonly secret: string;
  /** In a person's own codespace, the agent's session whose stand-in it is; undefined: its person's own. */
  readonly agent?: AgentThere | undefined;
}

/**
 * POST /api/runner/secrets/use: may this agent's start use the held-back secret `<scope>:<NAME>` now: its box
 * and place, judged afresh by the start's own rule (resolve's three calls, then the one level's keys object, 4
 * in all). A level this start doesn't read, a secret deleted, deselected for its repository or agent, or no
 * longer held back: refused, in a sentence its person can act on. The door caches an answer for at most
 * SecretUse's 10 s, so a revocation applies within seconds (the wiki's How-an-agent-uses-a-key-it-never-sees).
 * An agent's session in a person's codespace is asked about as forAgent asks: 1 more.
 */
async function useSecret(
  call: SecretsCall,
  question: UseQuestion,
): Promise<Codespaces.UseAnswer> {
  const m = /^([ra][1-9]\d{0,15}):([A-Z_][A-Z0-9_]{0,254})$/.exec(
    question.secret,
  );
  const [, scopeName, name] = m ?? [];
  if (scopeName === undefined || name === undefined)
    return { may: false, message: "no such held-back secret" };
  const use: Use = { scope: scopeName, name };
  const there =
    question.agent === undefined
      ? undefined
      : await resolveThere(call, question.agent, use);
  if (question.agent !== undefined && there === undefined)
    return {
      may: false,
      message:
        name +
        " is only for an agent's session while it works in this codespace, and that one doesn't anymore",
    };
  const resolved = there?.resolved ?? (await resolve(call, use));
  const level = resolved?.scopes.find(
    (l) => Codespaces.scopeName(l.scope) === scopeName,
  );
  if (
    resolved === undefined ||
    level === undefined ||
    (there !== undefined &&
      ((level.level !== "user" && !there.mayGive(resolved.repo?.ownerId)) ||
        STANDARD_NAMES.has(name)))
  )
    return {
      may: false,
      message:
        name +
        " isn't given to this machine anymore: whoever works here no longer writes the repository it's kept for",
    };
  return await CodespacesClient.useFor(resolved.keys, level.scope, {
    ...queryAt(resolved, level.level),
    name,
  });
}

export type {
  AgentThere,
  KeyQuestion,
  StartSecret,
  StartSecretsAnswer,
  UseQuestion,
};
export { forAgent, keyThere, startSecrets, useKeyThere, useSecret };

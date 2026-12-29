// The ci aspect's Actions secrets and configuration variables (GitHub's actions/secrets and
// actions/variables), migration ci 14.
//
// - A secret's value goes in and never comes out of the API: it's kept sealed under DATA_KEYS
//   (webhooks-seal.ts, under its own HKDF use), opened only for a run's registration answer, which
//   its runner alone reads, and never for a fork's pull (its run gets no secrets).
// - A value arrives only sealed to the repository's public key, as `gh secret set` sends it (GitHub's
//   sealed box, secret-seal.ts), and is opened here with the private key, itself kept sealed. A value in
//   clear is refused, as GitHub refuses it (the wiki's How-an-agent-uses-a-key-it-never-sees).
// - A variable is configuration, readable by readers and not masked: every dispatch sends them all
//   (`vars`), at most MAX_VARIABLES and MAX_VARIABLES_TOTAL bytes, so a dispatch's size is bounded. The
//   organization's that apply here go under them, in the room they leave.
//
// Names are lib's one rule (secret-names.ts), GitHub's for an Actions secret. Without DATA_KEYS nothing
// is sealed, so a secret is refused with 503.
import * as Audit from "@githost/lib/audit";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { nameAt, secretName } from "@githost/lib/secret-names";
import nacl from "tweetnacl";
import * as Codespaces from "../codespaces/codespaces.ts";
import * as CodespacesClient from "../codespaces/codespaces-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as OrgVariablesClient from "../org-variables/org-variables-client.ts";
import { openSecret, sealSecret } from "../webhooks/webhooks-seal.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Ci from "./ci.ts";
import * as SavedNamesMark from "../saved-names/saved-names-mark.ts";
import * as CiSecretsSql from "./ci-secrets-sql.ts";
import { b64, sealOpen, sealTo, unb64 } from "./secret-seal.ts";

/** Most secrets a repository keeps (GitHub's 100). */
const MAX_SECRETS = 100;
/** Most bytes of one secret's value (GitHub's 48 KB). */
const MAX_SECRET_BYTES = 48 * 1024;
/** Most variables a repository keeps (GitHub's 500). */
const MAX_VARIABLES = 500;
/** Most bytes of one variable's value (GitHub's 48 KB). */
const MAX_VARIABLE_BYTES = 48 * 1024;
/** Most bytes of all of a repository's variables (GitHub's 256 KB). */
const MAX_VARIABLES_TOTAL = 256 * 1024;

/** DATA_KEYS' HKDF use for CI secrets: a webhook's sealed secret never opens as one. */
const SECRETS_USE = "githost ci secret v1";

const encoder = new TextEncoder();

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const notFound = (what: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " not found",
  });
};
const noKeys = (): never => {
  throw new HttpError({
    status: 503,
    type: "unavailable",
    message: "this instance has no DATA_KEYS, so it can't keep secrets",
  });
};

/**
 * A secret's or a variable's name as GitHub takes it (lib's secret-names.ts), upper-cased. 422 otherwise.
 * Setting a secret's value asks the rest of the rule too (putSecret), so one kept under a name an earlier
 * rule let by can still be read and deleted.
 */
function nameOf(raw: unknown, what: "secret" | "variable"): string {
  const named = secretName(raw, what);
  return "refused" in named ? invalid(named.refused) : named.name;
}

const bytesOf = (s: string): number => encoder.encode(s).length;

const seal = (context: Repo.Context, value: string): Promise<string> =>
  context.env.DATA_KEYS === ""
    ? noKeys()
    : sealSecret(
        context.env.DATA_KEYS,
        context.entity.repoId,
        value,
        SECRETS_USE,
      );

const open = (context: Repo.Context, sealed: string): Promise<string | null> =>
  openSecret(context.env.DATA_KEYS, context.entity.repoId, sealed, SECRETS_USE);

/**
 * GET actions/secrets/public-key: the repository's sealed-box public key, made on first use. A kept
 * pair whose private key doesn't open here (a restore from another repository, a key no longer in
 * DATA_KEYS) is replaced, so a value sealed to the old one is refused by its key_id.
 */
async function publicKey(context: Repo.Context): Promise<Ci.SecretsKey> {
  const { sql } = context;
  const had = CiSecretsSql.selectKey(sql);
  if (had !== undefined && (await open(context, had.privateKey)) !== null)
    return { keyId: had.keyId, key: had.publicKey };
  const pair = nacl.box.keyPair();
  const sealed = await seal(context, b64(pair.secretKey));
  const keyId = String(
    crypto
      .getRandomValues(new Uint32Array(2))
      .reduce((a, x) => a * 2 ** 32 + x, 0) % 1e16,
  ).padStart(16, "1");
  return context.storage.transactionSync(() => {
    // Another call made one meanwhile: that one stands.
    const now = CiSecretsSql.selectKey(sql);
    if (now !== undefined && now.privateKey !== had?.privateKey)
      return { keyId: now.keyId, key: now.publicKey };
    CiSecretsSql.putKey(sql, {
      keyId,
      publicKey: b64(pair.publicKey),
      privateKey: sealed,
    });
    return { keyId, key: b64(pair.publicKey) };
  });
}

/** A PUT's body: the value in clear, or sealed to the public key as `gh` sends it. 422 otherwise. */
function parseSecretPut(body: unknown): Ci.SecretPut {
  const get = (k: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, k)
      : undefined;
  const encrypted = get("encrypted_value");
  if (encrypted !== undefined) {
    const keyId = get("key_id");
    if (typeof encrypted !== "string" || typeof keyId !== "string")
      return invalid("encrypted_value and key_id must be strings");
    if (encrypted.length > (MAX_SECRET_BYTES * 4) / 3 + 128)
      invalid("a secret is at most " + String(MAX_SECRET_BYTES) + " bytes");
    return { encrypted, keyId };
  }
  // GitHub's PUT only: a value in clear is never taken (the wiki's How-an-agent-uses-a-key-it-never-sees). githost's own pages seal first.
  return invalid(
    "send encrypted_value and key_id: the value sealed to actions/secrets/public-key, as gh secret set does",
  );
}

/** The clear value a PUT carries, opened with the private key when it came sealed. */
async function valueOf(
  context: Repo.Context,
  put: Ci.SecretPut,
): Promise<string> {
  const pair = CiSecretsSql.selectKey(context.sql);
  if (pair === undefined || pair.keyId !== put.keyId)
    return invalid(
      "key_id is not this repository's current public key; fetch actions/secrets/public-key",
    );
  const sk = await open(context, pair.privateKey);
  const skBytes = sk === null ? undefined : unb64(sk);
  if (skBytes === undefined)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "this repository's secrets key doesn't open with DATA_KEYS",
    });
  const c = unb64(put.encrypted);
  const pk = unb64(pair.publicKey);
  const m =
    c !== undefined && pk !== undefined ? sealOpen(c, pk, skBytes) : undefined;
  if (m === undefined)
    return invalid(
      "encrypted_value is not a sealed box for this repository's public key",
    );
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      m,
    );
  } catch {
    return invalid("the decrypted secret is not UTF-8");
  }
}

/**
 * `value` as a PUT carries it: sealed to this repository's public key, as `gh secret set` seals it. For a
 * caller inside repo holding a value in clear (tests; a page's server seals with secret-seal.ts sealValue).
 */
async function sealedFor(
  context: Repo.Context,
  value: string,
): Promise<Ci.SecretPut> {
  const key = await publicKey(context);
  const pk = unb64(key.key);
  if (pk === undefined) throw new Error("ci secrets: no public key");
  return {
    encrypted: b64(sealTo(encoder.encode(value), pk)),
    keyId: key.keyId,
  };
}

/** A secret as a PUT sends it, its name and value checked and sealed to be kept. 422 past MAX_SECRET_BYTES. */
async function sealedPut(
  context: Repo.Context,
  rawName: string,
  put: Ci.SecretPut,
): Promise<{ readonly name: string; readonly sealed: string }> {
  const name = nameOf(rawName, "secret");
  const at = nameAt(name, "actions", "repository");
  if ("refused" in at) invalid(at.refused);
  const value = await valueOf(context, put);
  if (bytesOf(value) > MAX_SECRET_BYTES)
    invalid("a secret is at most " + String(MAX_SECRET_BYTES) + " bytes");
  return { name, sealed: await seal(context, value) };
}

/** Whose account saves it, for the owner's list of everything saved (githost#1072). */
const byOf = (access: Repo.ContextAccess): number | null =>
  Audit.actorOfClaims(access.claims).by?.id ?? null;

/** PUT actions/secrets/:name: kept sealed. `created` when it's new. 422 past MAX_SECRETS or bytes. */
async function putSecret(
  access: Repo.ContextAccess,
  rawName: string,
  put: Ci.SecretPut,
  now: number,
): Promise<{ readonly created: boolean }> {
  const { context } = access;
  const { name, sealed } = await sealedPut(context, rawName, put);
  const { sql } = context;
  return AuditActs.byCaller(access, { now }, () => {
    const had = CiSecretsSql.selectSecret(sql, name) !== undefined;
    if (!had && CiSecretsSql.countSecrets(sql) >= MAX_SECRETS)
      invalid("at most " + String(MAX_SECRETS) + " secrets per repository");
    CiSecretsSql.putSecret(sql, name, sealed, { now, by: byOf(access) });
    SavedNamesMark.changed(sql);
    return { created: !had };
  });
}

function getSecret(context: Repo.Context, rawName: string): Ci.SecretVal {
  return (
    CiSecretsSql.selectSecret(context.sql, nameOf(rawName, "secret")) ??
    notFound("secret")
  );
}

function listSecrets(
  context: Repo.Context,
  limit: number,
  offset: number,
): Ci.Secrets {
  return {
    totalCount: CiSecretsSql.countSecrets(context.sql),
    secrets: CiSecretsSql.selectSecrets(context.sql, limit, offset),
  };
}

function deleteSecret(
  access: Repo.ContextAccess,
  rawName: string,
  now: number,
): void {
  const name = nameOf(rawName, "secret");
  const { sql } = access.context;
  const gone = AuditActs.byCaller(access, { now }, () => {
    // What let the mods send it goes too (pushhooks-secrets.ts): a value set under this name later is theirs only
    // once an administrator grants it.
    sql.exec("DELETE FROM push_hook_secrets WHERE name = ?", name);
    const had = CiSecretsSql.deleteSecret(sql, name);
    if (had) SavedNamesMark.changed(sql);
    return had;
  });
  if (!gone) notFound("secret");
}

/**
 * The secrets a job gets, opened: those it names, or ("all": its file doesn't say which) every one.
 * One that doesn't open here is logged and left out. Only for a run of the repository's own code
 * (ci-dispatch-ops.ts), which the caller asked.
 */
async function secretsFor(
  context: Repo.Context,
  names: readonly string[] | "all",
): Promise<Readonly<Record<string, string>>> {
  // The owner's organization secrets first, so the repository's own of the same name wins, as on GitHub.
  return {
    ...(await orgSecretsFor(context, names)),
    ...(await ownSecretsFor(context, names)),
  };
}

/**
 * The repository's own secrets among `names`, opened, with no call out: what a mod may be given
 * (pushhooks-secrets.ts). One that doesn't open is logged and left out.
 */
const ownSecretsFor = (
  context: Repo.Context,
  names: readonly string[] | "all",
): Promise<Readonly<Record<string, string>>> =>
  openedOf(context, CiSecretsSql.selectSealed(context.sql, MAX_SECRETS), names);

/** Those of `kept` among `names`, opened. */
async function openedOf(
  context: Repo.Context,
  kept: readonly { readonly name: string; readonly value: string }[],
  names: readonly string[] | "all",
): Promise<Readonly<Record<string, string>>> {
  const out: Record<string, string> = {};
  for (const { name, value } of kept) {
    if (names !== "all" && !names.includes(name)) continue;
    const opened = await open(context, value);
    if (opened === null) {
      console.error(
        `ci: secret ${name} of r${String(context.entity.repoId)} doesn't open with DATA_KEYS`,
      );
      continue;
    }
    out[name] = opened;
  }
  return out;
}

/** CI's own call to its organization's keys object, for what its runs read there. */
const orgAccessOf = async ({
  env,
}: Repo.Context): Promise<CodespacesClient.Access> => ({
  KeysDomain: env.KeysDomain,
  token: await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "actions-job", anonymous: true },
    rid: crypto.randomUUID(),
  }),
});

/**
 * The repository's organization's Actions secrets that apply to it (visibility all, private, or selected
 * for it), opened: one call to the organization's object (`o<ownerId>`, Codespaces.Scope's `actions`). An
 * owner that's a person has none there. One that doesn't open is logged and left out; an organization
 * whose object can't be reached costs the job its organization's secrets, never the run.
 */
async function orgSecretsFor(
  context: Repo.Context,
  names: readonly string[] | "all",
): Promise<Record<string, string>> {
  const { env, entity } = context;
  const out: Record<string, string> = {};
  if (env.DATA_KEYS === "") return out;
  const scope: Codespaces.Scope = {
    kind: "account",
    accountId: entity.ownerId,
    actions: true,
  };
  let found: Codespaces.StartAnswer;
  try {
    found = await CodespacesClient.forStart(await orgAccessOf(context), scope, {
      repoId: entity.repoId,
      private: entity.visibility !== "public",
    });
  } catch (error) {
    console.error(
      failureLine(
        `ci: the organization secrets of a${String(entity.ownerId)} for r${String(entity.repoId)} weren't read`,
        error,
      ),
    );
    return out;
  }
  for (const { name, box } of found.secrets) {
    if (box === null || (names !== "all" && !names.includes(name))) continue;
    const opened = await openSecret(
      env.DATA_KEYS,
      entity.ownerId,
      box,
      Codespaces.ACTIONS_USE,
    );
    if (opened === null) {
      console.error(
        `ci: organization secret ${name} of a${String(entity.ownerId)} doesn't open with DATA_KEYS`,
      );
      continue;
    }
    out[name] = opened;
  }
  return out;
}

// ---- configuration variables ----

function valueOfVariable(raw: unknown): string {
  if (typeof raw !== "string") return invalid("value is required (a string)");
  if (bytesOf(raw) > MAX_VARIABLE_BYTES)
    invalid("a variable is at most " + String(MAX_VARIABLE_BYTES) + " bytes");
  return raw;
}

/** A create's or an update's body: {name, value}, each where it's given. 422 when malformed. */
function parseVariableWrite(body: unknown, create: boolean): Ci.VariableWrite {
  const get = (k: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, k)
      : undefined;
  const name = get("name");
  const value = get("value");
  if (create)
    return { name: nameOf(name, "variable"), value: valueOfVariable(value) };
  return {
    ...(name === undefined ? {} : { name: nameOf(name, "variable") }),
    ...(value === undefined ? {} : { value: valueOfVariable(value) }),
  };
}

/** Where variables are kept, the repository's or an environment's, and how many it takes. */
interface VariableStore {
  readonly select: (name: string) => Ci.VariableVal | undefined;
  readonly count: () => number;
  /** The bytes of every value but `name`'s. */
  readonly bytesBesides: (name: string) => number;
  readonly insert: (name: string, value: string) => void;
  /** `name` is `to` now, with `value`. */
  readonly update: (name: string, to: string, value: string) => void;
  readonly whose: "repository" | "environment";
  readonly most: number;
  readonly mostBytes: number;
}

/**
 * Create a variable (`rawName` undefined: 409 when it exists), or change the one named so (404 when there's
 * none; a `name` renames it, 409 onto another). 422 past what the store takes. In its caller's transaction.
 */
function writeVariable(
  store: VariableStore,
  rawName: string | undefined,
  write: Ci.VariableWrite,
): void {
  const name =
    rawName === undefined
      ? nameOf(write.name, "variable")
      : nameOf(rawName, "variable");
  const had = store.select(name);
  const create = rawName === undefined;
  if (create && had !== undefined)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "Already exists - Variable already exists",
    });
  if (!create && had === undefined) notFound("variable");
  const to =
    create || write.name === undefined ? name : nameOf(write.name, "variable");
  if (to !== name && store.select(to) !== undefined)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "Already exists - Variable " + to + " already exists",
    });
  const value = write.value ?? had?.value ?? "";
  if (store.bytesBesides(name) + bytesOf(value) > store.mostBytes)
    invalid(
      (store.whose === "repository" ? "a" : "an") +
        " " +
        store.whose +
        "'s variables are at most " +
        String(store.mostBytes) +
        " bytes in all",
    );
  if (had === undefined && store.count() >= store.most)
    invalid("at most " + String(store.most) + " variables per " + store.whose);
  if (had === undefined) store.insert(to, value);
  else store.update(name, to, value);
}

/** POST actions/variables (`rawName` undefined) or PATCH actions/variables/:name: the repository's own. */
function putVariable(
  context: Repo.Context,
  rawName: string | undefined,
  write: Ci.VariableWrite,
  now: number,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    writeVariable(
      {
        select: (name) => CiSecretsSql.selectVariable(sql, name),
        count: () => CiSecretsSql.countVariables(sql),
        bytesBesides: (name) => CiSecretsSql.variableBytesBesides(sql, name),
        insert: (name, value) =>
          CiSecretsSql.insertVariable(sql, name, value, now),
        update: (name, to, value) =>
          CiSecretsSql.updateVariable(sql, name, to, value, now),
        whose: "repository",
        most: MAX_VARIABLES,
        mostBytes: MAX_VARIABLES_TOTAL,
      },
      rawName,
      write,
    );
  });
}

function getVariable(context: Repo.Context, rawName: string): Ci.VariableVal {
  return (
    CiSecretsSql.selectVariable(context.sql, nameOf(rawName, "variable")) ??
    notFound("variable")
  );
}

function listVariables(
  context: Repo.Context,
  limit: number,
  offset: number,
): Ci.Variables {
  return {
    totalCount: CiSecretsSql.countVariables(context.sql),
    variables: CiSecretsSql.selectVariables(context.sql, limit, offset),
  };
}

function deleteVariable(context: Repo.Context, rawName: string): void {
  if (!CiSecretsSql.deleteVariable(context.sql, nameOf(rawName, "variable")))
    notFound("variable");
}

/**
 * Every variable, as a dispatch sends them (`vars`): bounded by MAX_VARIABLES and their total. `org` is
 * the organization's the run was planned with (orgVarsFor), and the repository's own value wins.
 */
function varsOf(
  context: Repo.Context,
  org: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = { ...org };
  for (const v of CiSecretsSql.selectVariables(context.sql, MAX_VARIABLES, 0))
    out[v.name] = v.value;
  return out;
}

/** Whether a workflow file may read `vars`: without the word in it, it can't. */
const namesVars = (source: string): boolean => /\bvars\b/.test(source);

/**
 * The organization's variables a run here reads, as they are now, in the room the repository's own leave:
 * one call to the organization's object, where an owner that's a person has none. A throw is the caller's
 * to try again: a run that read one as `''` could deploy to the wrong place.
 */
async function orgVarsFor(
  context: Repo.Context,
): Promise<Readonly<Record<string, string>>> {
  const { repoId, ownerId, visibility } = context.entity;
  const own = Object.entries(varsOf(context, {}));
  const { vars } = await OrgVariablesClient.forRun(
    await orgAccessOf(context),
    ownerId,
    {
      repoId,
      private: visibility !== "public",
      except: own.map(([name]) => name),
      room: MAX_VARIABLES_TOTAL - own.reduce((n, [, v]) => n + bytesOf(v), 0),
    },
  );
  return vars;
}

export type { VariableStore };
export {
  MAX_SECRET_BYTES,
  MAX_SECRETS,
  MAX_VARIABLES,
  MAX_VARIABLES_TOTAL,
  b64,
  byOf,
  deleteSecret,
  deleteVariable,
  getSecret,
  getVariable,
  listSecrets,
  listVariables,
  nameOf,
  namesVars,
  openedOf,
  orgVarsFor,
  ownSecretsFor,
  parseSecretPut,
  parseVariableWrite,
  publicKey,
  putSecret,
  putVariable,
  sealOpen,
  sealTo,
  sealedFor,
  sealedPut,
  secretsFor,
  unb64,
  valueOf as openSecretPut,
  varsOf,
  writeVariable,
};

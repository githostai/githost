// The keys routes' bodies, checked: people's at Repo's edge, and again in the object they're passed to. A
// refusal never repeats a key's value.
import * as Audit from "@githost/lib/audit";
import * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import { refusedName } from "@githost/lib/key-names";
import { contract, isInt, isObject, isStr } from "../tenant/tenant-parse.ts";
import * as Keys from "./keys.ts";

type Body = Readonly<Record<string, unknown>>;

const VISIBILITIES = ["public", "private", "internal"] as const;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * A key's name is a program's variable for it, with a secret's rules, and none a program reads for
 * something else (key-names.ts): it becomes a variable in the agent's container.
 */
function nameOf(value: unknown): string {
  const name = isStr(value) ? value.trim().toUpperCase() : "";
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name) || name.startsWith("GITHUB_"))
    return invalid(
      "name: letters, digits and underscores, at most 128, starting with no digit and not with GITHUB_",
    );
  const refused = refusedName(name);
  return refused === null ? name : invalid("name: " + refused);
}

/** The key itself: what a header can carry, without the space a paste brings along. */
function valueOf(value: unknown): string {
  const key = isStr(value) ? value.trim() : "";
  return key.length <= Keys.MAX_VALUE && /^[\x21-\x7e]+$/.test(key)
    ? key
    : invalid(
        "value: the key, on one line with no spaces, at most " +
          String(Keys.MAX_VALUE) +
          " characters",
      );
}

function whereOf(value: unknown): KeyPlace.Place {
  const place = KeyPlace.readPlace(value);
  return typeof place === "string" ? invalid(place) : place;
}

const idOf = (value: unknown, field: string): number =>
  isInt(value) && value > 0 ? value : contract(field + " must be an id");

/** One line, for a list: "Puts the maps site live". */
function aboutOf(value: unknown): string {
  const about = isStr(value) ? value.trim() : "";
  return about.length <= Keys.MAX_ABOUT &&
    !/\p{C}/u.test(about) &&
    (value === undefined || isStr(value))
    ? about
    : invalid(
        "about: what the key is for, on one line of at most " +
          String(Keys.MAX_ABOUT) +
          " characters",
      );
}

/** PUT /asks/:id/told's body: {told: [{id, login, chain}], line: {repo, id, url}}, at most Keys.MAX_TOLD told. */
const parseTold = (body: Body): Keys.ToldBody => ({
  told: toldOf(body.told),
  line: lineOf(body.line),
});

function lineOf(line: unknown): Keys.AskLine {
  if (!isObject(line) || !isStr(line.id) || !isStr(line.url))
    return contract("line: {repo, id, url}");
  const { id, url, repo } = line;
  if (repo === null) return { repo, id, url };
  const visibility = isObject(repo)
    ? VISIBILITIES.find((v) => v === repo.visibility)
    : undefined;
  if (!isObject(repo) || visibility === undefined)
    return contract("line.repo: {repoId, tenantId, visibility}, or null");
  return {
    repo: {
      repoId: idOf(repo.repoId, "line.repo.repoId"),
      tenantId: idOf(repo.tenantId, "line.repo.tenantId"),
      visibility,
    },
    id,
    url,
  };
}

function toldOf(told: unknown): readonly Keys.Told[] {
  if (!Array.isArray(told) || told.length > Keys.MAX_TOLD)
    return contract("told: at most " + String(Keys.MAX_TOLD) + " people");
  return told.map((t: unknown): Keys.Told => {
    const id: unknown = Reflect.get(Object(t), "id");
    const login: unknown = Reflect.get(Object(t), "login");
    const chain: unknown = Reflect.get(Object(t), "chain");
    return typeof login === "string" &&
      login !== "" &&
      typeof chain === "boolean"
      ? { id: idOf(id, "told.id"), login, chain }
      : contract("told: [{id, login, chain}]");
  });
}

const parseOwner = (body: Body): Keys.Owner => ({
  tenantId: idOf(body.tenantId, "tenantId"),
  generation:
    isInt(body.generation) && body.generation >= 0
      ? body.generation
      : contract("generation must be a count"),
});

const parseMoved = (body: Body): Keys.MovedBody => ({
  ...parseOwner(body),
  from: idOf(body.from, "from"),
  cause: Audit.parseCause(body.cause),
});

const parsePurge = (body: Body): Keys.PurgeBody => ({
  tenantId: idOf(body.tenantId, "tenantId"),
  cause: Audit.parseCause(body.cause),
});

/** What every write from Repo carries: only its claim reaches these routes, so who is as it said. */
function parseWrite(body: Body): Keys.Write {
  const actor = Audit.parseActor(body.actor);
  if (actor === null || actor.by === null)
    return contract("actor must say who is acting");
  return { ...parseOwner(body), actor };
}

type Saved = Omit<Keys.SaveBody, keyof Keys.Write>;
/** `admin` is Repo's to say, from its can(): never a caller's body. */
type Changed = Omit<Keys.ChangeBody, keyof Keys.Write | "admin">;
type Given = Omit<Keys.GiveBody, keyof Keys.Write | "admin">;

/** `sure`: as an answer's (readAnswer), for an agent's value that looks like another service's key. */
const sureOf = (value: unknown): boolean => {
  const sure = value ?? false;
  return typeof sure === "boolean" ? sure : invalid("sure: true or false");
};

const readSave = (body: Body): Saved => {
  const workflows = body.workflows ?? false;
  return {
    sure: sureOf(body.sure),
    name: nameOf(body.name),
    about: aboutOf(body.about),
    value: valueOf(body.value),
    where: whereOf(body.where),
    workflows:
      typeof workflows === "boolean"
        ? workflows
        : invalid("workflows: true to give it to this repository's workflows"),
    agents: [],
    repoIds: [],
    reposUntil: null,
  };
};

/** `until` as a person or an agent sends it. */
const untilOf = (value: unknown): number | null =>
  value === undefined || value === null
    ? null
    : isInt(value)
      ? value
      : invalid("until: a time in ms, or null");

/** `mayPassOn` as a person or an agent sends it: yes, unless they said no. */
const mayPassOnOf = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean"
    ? (value ?? true)
    : invalid("mayPassOn: true or false");

/** A save above one repository: who gets it, `agents: [{agentId, ownerId, until?, mayPassOn?}]` and `repoIds`, once each, the
 * repositories until `reposUntil`. */
function readAccountSave(body: Body): Saved {
  const agents = body.agents ?? [];
  const repoIds = body.repoIds ?? [];
  if (!Array.isArray(agents) || agents.length > Keys.MAX_USERS)
    return invalid("agents: at most " + String(Keys.MAX_USERS) + " of them");
  if (!Array.isArray(repoIds) || repoIds.length > Keys.MAX_REPOS)
    return invalid(
      "repositories: at most " + String(Keys.MAX_REPOS) + " of them",
    );
  if (body.workflows !== undefined && body.workflows !== false)
    return invalid(
      "workflows: only a repository's own key is given to workflows",
    );
  const named = new Map(
    agents.map((a: unknown): [number, Keys.SaveAgent] => {
      const agentId = idOf(Reflect.get(Object(a), "agentId"), "agentId");
      return [
        agentId,
        {
          agentId,
          ownerId: idOf(Reflect.get(Object(a), "ownerId"), "ownerId"),
          until: untilOf(Reflect.get(Object(a), "until")),
          mayPassOn: mayPassOnOf(Reflect.get(Object(a), "mayPassOn")),
        },
      ];
    }),
  );
  return {
    ...readSave(body),
    agents: [...named.values()],
    repoIds: [...new Set(repoIds.map((id: unknown) => idOf(id, "repoId")))],
    reposUntil: untilOf(body.reposUntil),
  };
}

const readGiveRepo = (
  body: Body,
): Omit<Keys.GiveRepoBody, keyof Keys.Write> => ({
  until: untilOf(body.until),
});

const parseGiveRepo = (body: Body): Keys.GiveRepoBody => ({
  ...readGiveRepo(body),
  ...parseWrite(body),
});

/** PUT /keys/:number/passed/:agentId, from the passing agent's home. */
function parsePass(body: Body): Keys.PassBody {
  const actor = Audit.parseActor(body.actor);
  if (actor === null) return contract("actor must say who is acting");
  return {
    ownerId: idOf(body.ownerId, "ownerId"),
    passerOwnerId: idOf(body.passerOwnerId, "passerOwnerId"),
    until: untilOf(body.until),
    actor,
  };
}

/** GET /held?repoId=&homeId=&among=: none of them for a repository's keys. */
function parseHeld(query: URLSearchParams): Keys.HeldQuery {
  const id = (field: string): number | null => {
    const raw = query.get(field);
    return raw === null ? null : idOf(Number(raw), field);
  };
  const among = (query.get("among") ?? "").split(",").filter((s) => s !== "");
  if (among.length > Keys.MAX_AMONG)
    return contract("among: at most " + String(Keys.MAX_AMONG));
  return {
    repoId: id("repoId"),
    homeId: id("homeId"),
    among: among.map((s) => idOf(Number(s), "among")),
  };
}

type Workflows = Omit<Keys.WorkflowsBody, keyof Keys.Write>;

function readWorkflows(body: Body): Workflows {
  const until = body.until ?? null;
  return {
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
  };
}

const parseWorkflows = (body: Body): Keys.WorkflowsBody => ({
  ...readWorkflows(body),
  ...parseWrite(body),
});

function readChange(body: Body): Changed {
  const value = body.value ?? null;
  const where = body.where ?? null;
  const about = body.about ?? null;
  if (value === null && where === null && about === null)
    return invalid("value, where or about: what to change");
  return {
    version:
      isInt(body.version) && body.version > 0
        ? body.version
        : invalid("version: the key's, as you last saw it"),
    about: about === null ? null : aboutOf(about),
    value: value === null ? null : valueOf(value),
    where: where === null ? null : whereOf(where),
    sure: sureOf(body.sure),
  };
}

function readGive(body: Body): Given {
  const until = body.until ?? null;
  return {
    ownerId: idOf(body.ownerId, "ownerId"),
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
    mayPassOn: mayPassOnOf(body.mayPassOn),
  };
}

/**
 * A person's half of Keys.TakeBody: `uses`, each `{number, user}`. Everyone's use of a key can be a hundred by itself,
 * so it comes alone.
 */
function readTake(body: Body): Pick<Keys.TakeBody, "uses"> {
  const { uses } = body;
  if (!Array.isArray(uses) || uses.length > Keys.MAX_TAKEN)
    return invalid("uses: at most " + String(Keys.MAX_TAKEN) + " of them");
  return {
    uses: uses.map((use: unknown) => {
      const number: unknown = Reflect.get(Object(use), "number");
      const user: unknown = Reflect.get(Object(use), "user");
      if (user === "everyone")
        return uses.length === 1
          ? { number: idOf(number, "number"), user }
          : invalid("uses: everyone's use of a key is taken by itself");
      return {
        number: idOf(number, "number"),
        user:
          user === "workflows" || user === "mirror" ? user : idOf(user, "user"),
      };
    }),
  };
}

const parseTake = (body: Body): Keys.TakeBody => ({
  ...readTake(body),
  ...parseWrite(body),
});

const adminOf = (body: Body): boolean =>
  typeof body.admin === "boolean"
    ? body.admin
    : contract("admin must be true or false");

const parseSave = (body: Body): Keys.SaveBody => ({
  ...readSave(body),
  ...parseWrite(body),
});
const parseAccountSave = (body: Body): Keys.SaveBody => ({
  ...readAccountSave(body),
  ...parseWrite(body),
});
const parseChange = (body: Body): Keys.ChangeBody => ({
  ...readChange(body),
  ...parseWrite(body),
  admin: adminOf(body),
});
/** What an agent sends to ask for a key: {name, where, why}. */
/** DELETE /asks/:id: {because?}, one line for the agent, in the words of whoever says no. */
function readDecline(body: Body): Keys.DeclineBody {
  const because = body.because ?? "";
  const said = isStr(because) ? because.trim() : null;
  return said !== null &&
    said.length <= Keys.MAX_BECAUSE &&
    !/\p{C}/u.test(said)
    ? { because: said === "" ? null : said }
    : invalid(
        "because: why not, on one line of at most " +
          String(Keys.MAX_BECAUSE) +
          " characters",
      );
}

/** PUT /keys/:number/users/:agentId/there: {notSet}, as the agent's machine answered; null: it's set. */
function parseThere(body: Body): Keys.There["notSet"] {
  if (body.notSet === null) return null;
  return Inbound.keyNotSetOf(body.notSet) ?? contract("notSet: why, or null");
}

function parseNearer(body: Body): Keys.NearerBody {
  const { keys } = body;
  if (!Array.isArray(keys) || keys.length > Keys.MAX_HELD)
    return contract("keys: at most " + String(Keys.MAX_HELD));
  return {
    keys: keys.map((given: unknown) => {
      const number: unknown = Reflect.get(Object(given), "number");
      const nearer: unknown = Reflect.get(Object(given), "nearer");
      if (!isInt(number) || number < 1) return contract("number: a key's");
      if (
        nearer !== null &&
        (typeof nearer !== "string" ||
          KeyPlace.parseKeyId(nearer) === undefined)
      )
        return contract("nearer: a key's id, or null");
      return { number, nearer };
    }),
  };
}

const readAsk = (body: Body): Pick<Keys.AskBody, "name" | "where" | "why"> => ({
  name: nameOf(body.name),
  where: whereOf(body.where),
  why: aboutOf(body.why ?? ""),
});

/** `repoId`: where an agent asking for an account's key was working; its own word, shown only to who may open it. */
const readWorkRepo = (body: Body): number | null => {
  const id = body.repoId ?? null;
  return id === null || (isInt(id) && id > 0)
    ? id
    : invalid("repoId: a repository's id, or null");
};

const parseAsk = (body: Body): Keys.AskBody & Keys.Owner => ({
  ...readAsk(body),
  ownerId: idOf(body.ownerId, "ownerId"),
  workRepoId:
    body.workRepoId === null ? null : idOf(body.workRepoId, "workRepoId"),
  ...parseOwner(body),
});

/** What a person sends to answer an ask: {value?, where?, until?, mayPassOn?}. */
function readAnswer(
  body: Body,
): Omit<Keys.AnswerBody, keyof Keys.Write | "admin"> {
  const value = body.value ?? null;
  const where = body.where ?? null;
  const until = body.until ?? null;
  return {
    sure: sureOf(body.sure),
    value: value === null ? null : valueOf(value),
    where: where === null ? null : whereOf(where),
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
    mayPassOn: mayPassOnOf(body.mayPassOn),
  };
}

const parseAnswer = (body: Body): Keys.AnswerBody => ({
  ...readAnswer(body),
  ...parseWrite(body),
  admin: adminOf(body),
});

const parseGive = (body: Body): Keys.GiveBody => ({
  ...readGive(body),
  ...parseWrite(body),
  admin: adminOf(body),
});

/** One use: every header the engine found the key's stand-in in, as it found it. */
function useOf(body: unknown): Keys.Use {
  if (!isObject(body)) return contract("uses must each be a use");
  const { key, host, method, path, headers } = body;
  if (!isStr(key) || !isStr(host) || !isStr(method) || !isStr(path))
    return contract("a use is {key, host, method, path, headers}");
  if (!Array.isArray(headers)) return contract("headers must be a list");
  return {
    key,
    host,
    method,
    path,
    headers: headers.map((h: unknown) => {
      const how = isObject(h) ? h.how : undefined;
      return isObject(h) && isStr(h.header) && KeyPlace.isForm(how)
        ? { header: h.header, how }
        : contract("headers must each be {header, how}");
    }),
  };
}

/** The engine's question. */
function parseUse(body: Body): Keys.UseBody {
  const { uses } = body;
  if (!Array.isArray(uses) || uses.length < 1 || uses.length > Keys.MAX_USES)
    return contract("uses must be 1 to " + String(Keys.MAX_USES) + " uses");
  // Left out where the asker has none to say: a repository's keys need neither.
  const id = (value: unknown, field: string): number | null =>
    value === undefined || value === null ? null : idOf(value, field);
  return {
    uses: uses.map(useOf),
    repoId: id(body.repoId, "repoId"),
    homeId: id(body.homeId, "homeId"),
  };
}

/** POST /use from a job's container: the job's id beside the uses. */
function parseJobUse(body: Body): Keys.JobUseBody {
  const { job } = body;
  if (!isInt(job) || job < 1) return contract("job must be a job's id");
  return { job, ...parseUse(body) };
}

/** POST /use on the engine's mirror claim: the mirror's repository's id beside the uses, as the engine sends it. */
function parseMirrorUse(body: Body): Keys.MirrorUseBody {
  const { mirror } = body;
  if (!isInt(mirror) || mirror < 1)
    return contract("mirror must be the mirror's repository's id");
  return { mirror, ...parseUse(body) };
}

const namesOf = (v: unknown, field: string): readonly string[] =>
  Array.isArray(v) && v.length <= 1000 && v.every(isStr)
    ? v
    : contract(field + " must be a list of names");

/** PUT /jobs/:jobId, from Repo. */
function parseJob(body: Body): Keys.JobBody {
  const { names, secrets, endsAt } = body;
  if (!isInt(endsAt) || endsAt < 0) return contract("endsAt must be a time");
  return {
    names: names === null ? null : namesOf(names, "names"),
    secrets: namesOf(secrets, "secrets"),
    endsAt,
  };
}

export type { Changed, Given, Saved, Workflows };
export {
  parseAccountSave,
  parseGiveRepo,
  parseHeld,
  parsePass,
  readAccountSave,
  readGiveRepo,
  parseChange,
  parseGive,
  parseJob,
  parseJobUse,
  parseMirrorUse,
  parseAnswer,
  parseAsk,
  parseTold,
  readAnswer,
  readAsk,
  readDecline,
  readWorkRepo,
  parseNearer,
  parseThere,
  parseMoved,
  parseOwner,
  parsePurge,
  parseSave,
  parseUse,
  parseWrite,
  readChange,
  readGive,
  readTake,
  parseTake,
  readSave,
  readWorkflows,
  parseWorkflows,
};

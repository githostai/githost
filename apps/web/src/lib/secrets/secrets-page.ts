// What a secrets Settings page does, at any level and of either kind: the list (with Delete's confirmation),
// and the form that adds or updates one. The route files only find the level and lay out the page; this
// owns the reads, the POST and what it comes to. A refused save shows the form again as it was typed,
// never with the value: the browser sealed it, and it's asked for again beside its field.
//
// Calls, past the route's own, with each function's in secrets.ts. At an account: the list 2; a secret's form 9
// at a person's, 6 at an organization's (2 more for a Claude key: who starts once it's there); a save 4, 2 more for the secret as it was (or that there's none), and 2 for a reply. At a
// repository: the list 1 (and 2 for its organization's, and for the agents that may still have one being deleted 3, or those just deleted, or deleted lately, 1 and 4), the form 2, a save 1 (and 1, and 2). A refused save shows the form again besides.
import { failureLine } from "@githost/lib/failure-line";
import type { AstroGlobal } from "astro";
import {
  LOGIN_NAME,
  MODEL_LOGIN_HOSTS,
  MODEL_LOGIN_NAMES,
  nameAt,
  secretName,
  siteAdminOnly,
  STANDARD_NAMES,
  SUBSCRIPTION_NAMES,
} from "@githost/lib/secret-names";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import { onRepo } from "../repo/collab";
import { waitingAt, type Waiting } from "../account/waiting";
import type { Services } from "../services/request";
import { heldToSend } from "./held";
import {
  agentChoices,
  chosenFor,
  deleteSecret,
  getSecret,
  listSecrets,
  NONE_CHOSEN,
  orgSecrets,
  pagePath,
  publicKey,
  putSecret,
  repoChoices,
  type Choice,
  type Chosen,
  type Place,
  type ListedSecret,
  type OrgSecrets,
  type Secret,
  type SecretPut,
  type Visibility,
} from "./secrets";
import { deletedLately, type DeletedSecret } from "./deleted-lately";
import { endSessions } from "./end-sessions";
import { stillRunning, type Running } from "./still-running";

/** Which page: the list, a new secret's form, or one secret's. */
export type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "new" }
  | { readonly kind: "edit"; readonly name: string };

/** What's wrong, by field; `form` for what belongs to no one field. */
export interface Problems {
  name?: string;
  /** The name is taken: the address of that secret's own form. */
  exists?: string;
  value?: string;
  repos?: string;
  hosts?: string;
  agents?: string;
  form?: string;
}

/** The form's fields, as they are or as typed: never the value. */
export interface Typed {
  /** The secret being changed; undefined: a new one. */
  readonly was: string | undefined;
  readonly name: string;
  readonly visibility: Visibility;
  readonly repoIds: readonly number[];
  /** Held back: chosen, or where the form doesn't offer it, as the secret is (held.ts). */
  readonly held: boolean;
  /** A link asked for it held back, where the form can't. */
  readonly asksHeld: boolean;
  /** One host to a line. */
  readonly hosts: string;
  readonly agents: "all" | "selected";
  readonly agentIds: readonly number[];
  /** The conversation that asked for it (`owner/repo#N`), answered when it's set; "" for none. */
  readonly thread: string;
  /** Whether saving answers it. */
  readonly reply: boolean;
  /** Repositories a link asked for by name, chosen once the form knows their ids. */
  readonly repoNames?: readonly string[];
}

export interface FormView {
  readonly mode: "form";
  readonly typed: Typed;
  readonly problems: Problems;
  readonly key: { readonly keyId: string; readonly key: string };
  /** What may be chosen, the chosen ones first even when they're past the first page. */
  readonly repos: readonly Choice[];
  readonly agents: readonly Choice[];
  /** How many more are chosen than the form shows (the API lists them all). */
  readonly moreRepos: number;
  readonly moreAgents: number;
  /** The agents that start once there's a Claude key for them; null for any other secret. */
  readonly waiting: Waiting | null;
  /** An agent passed it on to one it made, which keeps it here until it's unticked too. */
  readonly passedOn: boolean;
  /** A link asked for a new secret of this name, and there is one: this is its form. */
  readonly already?: boolean;
}

export interface ListView {
  readonly mode: "list";
  readonly secrets: readonly ListedSecret[];
  /** Its organization's that reach it too; undefined where it has none to say. */
  readonly fromOrg: OrgSecrets | undefined;
  /** Those deleted in the last day, unless one is just being deleted: newest first. */
  readonly lately: readonly DeletedSecret[];
  /** Which agents may still have the one just deleted, or asked about, or those of `lately`; undefined where there's none to say, or it isn't known. */
  readonly running: Running | undefined;
  /** A delete that didn't happen, in words. */
  readonly failed: string | undefined;
}

export type View = ListView | FormView;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** An exact name: the store takes no wildcard (lib's key-place.ts). */
const HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const text = (f: FormData, k: string): string => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};
const ids = (f: FormData, k: string): number[] => [
  ...new Set(
    f
      .getAll(k)
      .map((v) => Number(v))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  ),
];
const sentence = (m: string): string => {
  const t = m.replace(/\.$/, "");
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
};

/** Why `name` can't be a secret here, by lib's one rule (secret-names.ts); undefined when it can. */
function nameRefused(p: Place, name: string): string | undefined {
  const named = secretName(name);
  if ("refused" in named) return sentence(named.refused);
  const at = nameAt(named.name, p.kind, p.level.kind);
  return "refused" in at ? sentence(at.refused) : undefined;
}

/** Who may change a level's secrets, for a refusal (403). */
export function notYours(p: Place): string {
  const l = p.level;
  return l.kind === "user"
    ? "Only you can change your secrets."
    : l.kind === "organization"
      ? `Only ${l.login}'s owners can change its secrets.`
      : p.kind === "codespaces"
        ? `Only people who administer ${l.name} can change its Codespaces secrets.`
        : `Only people who can write to ${l.name} can change its secrets.`;
}

/** A refusal (403) in words: what would make it work where auth or the Repo said so, else who may. */
const refused403 = (p: Place, e: HttpError): string =>
  e.type === "sign-in-needed" ? sentence(e.message) : notYours(p);

/** Whether this level says which repositories, and which agents. */
const choosesRepos = (p: Place) => p.level.kind !== "repository";
export const choosesAgents = (p: Place) => p.level.kind === "user";
/**
 * Which secrets a form offers to hold back: Claude's own credentials, among a person's or an organization's Codespaces
 * secrets. For anything else a saved key does the same and more, so the form points there (githost/githost#757).
 */
export const holdsBack = (p: Place, name: string) =>
  p.kind === "codespaces" &&
  p.level.kind !== "repository" &&
  STANDARD_NAMES.has(name);

/**
 * Whether the form asks only for the key: a new Claude API key with every other answer as githost starts it, so there's
 * nothing else to ask, and the form says those answers with a way to change them (githost#870). A link that asks for
 * anything else, an answer already changed and one that's refused each get the whole form.
 */
export const asksOnlyForKey = (p: Place, v: FormView): boolean =>
  v.typed.was === undefined &&
  v.typed.name === "ANTHROPIC_API_KEY" &&
  holdsBack(p, v.typed.name) &&
  v.typed.held &&
  v.typed.hosts === MODEL_LOGIN_HOSTS.join("\n") &&
  v.typed.thread === "" &&
  v.typed.repoIds.length === 0 &&
  (v.typed.repoNames ?? []).length === 0 &&
  (choosesAgents(p)
    ? v.typed.agents === "all"
    : v.typed.visibility === "all") &&
  Object.keys(v.problems).every((k) => k === "value" || k === "form");

/** A conversation's address as a link gives it: `owner/repo#N`. */
const THREAD = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;

/** What a link asks for: `?name=&held=1&hosts=&repo=owner/name&thread=owner/repo#N`. */
function askedBy(q: URLSearchParams) {
  const hosts = q
    .getAll("hosts")
    .join("\n")
    .split(/[\s,]+/)
    .filter((h) => h !== "")
    .join("\n");
  const name = (q.get("name") ?? "").trim().toUpperCase();
  const thread = (q.get("thread") ?? "").trim();
  return {
    name: NAME.test(name) ? name : "",
    hosts,
    held: q.get("held") === "1" || hosts !== "",
    thread: THREAD.test(thread) ? thread : "",
    repoNames: q
      .getAll("repo")
      .map((x) => x.trim().toLowerCase())
      .filter((x) => x !== ""),
  };
}

/** An existing secret's form, with what a link asked for a new one by its name. */
function itsForm(p: Place, name: string, q: URLSearchParams): string {
  const to = new URLSearchParams({ already: "1" });
  for (const k of ["held", "hosts", "repo", "thread"])
    for (const v of q.getAll(k)) to.append(k, v);
  return `${pagePath(p, { edit: name })}?${to}`;
}

/**
 * A new secret's form as it starts (access.md §5: a person's is used by the agents it's given to, none yet),
 * or as an agent's link asks for it (askedBy). A link only fills the form in; the person still gives the value
 * and saves.
 */
function fresh(p: Place, q: URLSearchParams): Typed {
  const { name, hosts, held, thread, repoNames } = askedBy(q);
  // A model login starts as githost keeps a new one (secret-names.ts newSecretDefaults): held back to Anthropic's
  // API, for all its account's agents: an organization's by being for all its repositories, since one for some of them
  // leaves out every agent that works in none. Shown so, since a save sends what's shown.
  const startsHeld = MODEL_LOGIN_NAMES.has(name) && holdsBack(p, name) && !held;
  const login = MODEL_LOGIN_NAMES.has(name);
  return {
    was: undefined,
    name,
    visibility:
      p.level.kind === "organization"
        ? repoNames.length > 0
          ? "selected"
          : login
            ? "all"
            : "private"
        : "selected",
    repoIds: [],
    held: holdsBack(p, name) && (held || startsHeld),
    asksHeld: held && !holdsBack(p, name),
    hosts: startsHeld ? MODEL_LOGIN_HOSTS.join("\n") : hosts,
    agents: login && p.level.kind === "user" ? "all" : "selected",
    agentIds: [],
    thread,
    reply: true,
    repoNames,
  };
}

/** The form's reads: the key, and what may be chosen with what's chosen first. */
async function formView(
  astro: AstroGlobal,
  p: Place,
  typed: Typed,
  problems: Problems,
  chosen: Chosen = NONE_CHOSEN,
): Promise<FormView> {
  const s = astro.locals.services;
  // On a new one whose name is still to be typed, it may become Claude's, and the form then says whom that starts.
  const startsAgents =
    p.kind === "codespaces" &&
    p.level.kind !== "repository" &&
    (typed.was === undefined || MODEL_LOGIN_NAMES.has(typed.name));
  const [key, repos, agents, waiting] = await Promise.all([
    publicKey(s, p),
    choosesRepos(p) ? repoChoices(s, p.level) : Promise.resolve([]),
    choosesAgents(p) ? agentChoices(s, p.level) : Promise.resolve([]),
    startsAgents
      ? waitingAt(s, p.level.id, astro.locals.me?.name ?? "")
      : Promise.resolve(null),
  ]);
  const merge = (first: readonly Choice[], rest: readonly Choice[]) => {
    const seen = new Set(first.map((c) => c.id));
    return [...first, ...rest.filter((c) => !seen.has(c.id))];
  };
  const pickedRepos = chosen.repos.items;
  const pickedAgents = chosen.agents.items;
  const named = typed.repoNames ?? [];
  if (named.length > 0)
    typed = {
      ...typed,
      repoIds: [
        ...typed.repoIds,
        ...repos
          .filter((r) => named.includes(r.name.toLowerCase()))
          .map((r) => r.id),
      ],
    };
  return {
    mode: "form",
    typed,
    problems,
    key,
    repos: merge(pickedRepos, repos),
    agents: merge(pickedAgents, agents),
    moreRepos: Math.max(0, chosen.repos.total - pickedRepos.length),
    moreAgents: Math.max(0, chosen.agents.total - pickedAgents.length),
    passedOn: chosen.passedOn,
    waiting,
  };
}

/** The form for `secret` as it is now. */
async function editView(
  astro: AstroGlobal,
  p: Place,
  secret: Secret,
): Promise<FormView> {
  const s = astro.locals.services;
  const asked = askedBy(astro.url.searchParams);
  const selectingRepos =
    choosesRepos(p) &&
    (p.level.kind === "user" || secret.visibility === "selected");
  const chosen = await chosenFor(s, p, secret.name, {
    repos: selectingRepos,
    agents: choosesAgents(p) && secret.agents === "selected",
  });
  const view = await formView(
    astro,
    p,
    {
      was: secret.name,
      name: secret.name,
      visibility: secret.visibility ?? "selected",
      repoIds: chosen.repos.items.map((r) => r.id),
      // Asked for by a link, it's filled in for the person to save, as a new one's is.
      held:
        secret.heldBack !== null || (asked.held && holdsBack(p, secret.name)),
      asksHeld:
        asked.held && secret.heldBack === null && !holdsBack(p, secret.name),
      hosts: secret.heldBack?.hosts.join("\n") ?? asked.hosts,
      agents: secret.agents ?? "selected",
      agentIds: chosen.agents.items.map((a) => a.id),
      thread: asked.thread,
      reply: true,
      repoNames: asked.repoNames,
    },
    {},
    chosen,
  );
  return {
    ...view,
    already: astro.url.searchParams.get("already") === "1",
  };
}

/** A save: the form again with what's wrong, or where to go. */
async function save(
  astro: AstroGlobal,
  p: Place,
  mode: Mode,
  f: FormData,
): Promise<Response | FormView> {
  const was = mode.kind === "edit" ? mode.name : undefined;
  const name = (was ?? text(f, "name")).trim().toUpperCase();
  const v = text(f, "visibility");
  const typed: Typed = {
    was,
    name,
    visibility:
      v === "all" || v === "private" || v === "selected" ? v : "selected",
    repoIds: ids(f, "repo"),
    held: text(f, "held") === "1",
    asksHeld: text(f, "asks_held") === "1",
    hosts: text(f, "hosts").trim(),
    agents: text(f, "agents") === "all" ? "all" : "selected",
    agentIds: ids(f, "agent"),
    thread: THREAD.test(text(f, "thread")) ? text(f, "thread") : "",
    reply: text(f, "reply") === "1",
  };
  const encryptedValue = text(f, "encrypted_value");
  const keyId = text(f, "key_id");
  const sent = encryptedValue !== "" && keyId !== "";
  const problems: Problems = {};
  if (was === undefined) {
    const refused = nameRefused(p, name);
    if (refused !== undefined) problems.name = refused;
    if (!sent)
      problems.value =
        text(f, "sealing") === "1"
          ? "Give it a value."
          : "Nothing arrived. Paste it again once this page has loaded. If that keeps happening, turn on JavaScript: your browser seals the value before it's sent.";
  }
  const hosts = typed.hosts
    .split(/\s+/)
    .map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/.*$/, ""),
    )
    .filter((h) => h !== "");
  // Remote Control's login goes whole to the agents Remote Control is on for, which each agent's page says:
  // choosing agents here would change nothing.
  const remoteLogin = p.kind === "codespaces" && name === LOGIN_NAME;
  if (remoteLogin && (typed.agents === "all" || typed.agentIds.length > 0))
    problems.name =
      "This one goes to the agents Remote Control is on for, so it can't be given to agents here. Turn Remote Control on or off on each agent's page.";
  if (holdsBack(p, name) && typed.held) {
    const bad = hosts.filter((h) => !HOST.test(h));
    if (hosts.length === 0)
      problems.hosts =
        "Name at least one host it goes to, such as api.anthropic.com.";
    else if (bad.length > 0)
      problems.hosts = `${bad.join(", ")} ${bad.length === 1 ? "isn't a host name" : "aren't host names"}. Give each as a name, such as api.anthropic.com.`;
  }
  if (
    p.level.kind === "organization" &&
    typed.visibility === "selected" &&
    typed.repoIds.length === 0 &&
    !(was !== undefined && text(f, "repos_kept") === "1")
  )
    problems.repos = "Choose at least one repository, or another option.";

  // More are chosen than the form shows: it can't say which, so what's chosen stays as it is, and a refused
  // form reads it again rather than come back with nothing chosen.
  const keepRepos = was !== undefined && text(f, "repos_kept") === "1";
  const keepAgents = was !== undefined && text(f, "agents_kept") === "1";
  const again = async (status: number) => {
    if (sent && problems.value === undefined)
      problems.value =
        "Give the value again: githost never sends a secret back.";
    astro.response.status = status;
    if (!keepRepos && !keepAgents) return formView(astro, p, typed, problems);
    const chosen = await chosenFor(astro.locals.services, p, name, {
      repos: keepRepos,
      agents: keepAgents,
    });
    const kept = {
      ...typed,
      repoIds: keepRepos ? chosen.repos.items.map((r) => r.id) : typed.repoIds,
      agentIds: keepAgents
        ? chosen.agents.items.map((a) => a.id)
        : typed.agentIds,
    };
    return formView(astro, p, kept, problems, chosen);
  };
  if (Object.keys(problems).length > 0) return again(422);

  // A held-back secret's headers and calls are kept when its hosts change; unchanged, it isn't sent.
  const had =
    was !== undefined && holdsBack(p, name)
      ? ((await getSecret(astro.locals.services, p, was))?.heldBack ?? null)
      : null;
  const heldBack = heldToSend({
    offered: holdsBack(p, name),
    held: typed.held,
    hosts,
    had,
    starts:
      was === undefined && MODEL_LOGIN_NAMES.has(name)
        ? MODEL_LOGIN_HOSTS
        : null,
  });
  const put: SecretPut = {
    ...(sent ? { sealed: { encryptedValue, keyId } } : {}),
    ...(p.level.kind === "organization"
      ? { visibility: typed.visibility }
      : {}),
    ...(p.level.kind === "user" ? { visibility: "selected" as const } : {}),
    ...(choosesRepos(p) &&
    !keepRepos &&
    (p.level.kind === "user" || typed.visibility === "selected")
      ? { selectedRepositoryIds: typed.repoIds }
      : {}),
    ...heldBack,
    ...(choosesAgents(p) && !remoteLogin
      ? {
          agents: typed.agents,
          ...(typed.agents === "selected" && !keepAgents
            ? { selectedAgentIds: typed.agentIds }
            : {}),
        }
      : {}),
  };
  try {
    // A value that's replaced is gone for good, so a new secret never takes a name that's set.
    if (
      was === undefined &&
      (await getSecret(astro.locals.services, p, name)) !== undefined
    ) {
      problems.name = `${name} is already set here.`;
      problems.exists = itsForm(
        p,
        name,
        new URLSearchParams(
          typed.thread === "" ? {} : { thread: typed.thread },
        ),
      );
      return await again(409);
    }
    await putSecret(astro.locals.services, p, name, put);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404 && was !== undefined) return astro.rewrite("/404");
    // A held-back secret's new host, or no longer holding it back, takes the value again.
    // And a Claude key Anthropic refuses is the value's to put right.
    if (e.type === "value-needed" || e.type === "key-refused") {
      problems.value =
        sentence(e.message) +
        (e.type === "key-refused"
          ? " Nothing was saved. Paste the key again, whole, or make a new one."
          : "");
      return again(e.status);
    }
    if (e.type === "own-address") {
      problems.hosts = sentence(e.message);
      return again(e.status);
    }
    problems.form =
      e.status !== 403
        ? sentence(e.message)
        : SUBSCRIPTION_NAMES.has(name)
          ? siteAdminOnly(name)
          : refused403(p, e);
    return again(e.status);
  }
  const did = was === undefined ? "added" : "updated";
  const replied =
    typed.thread === "" || !typed.reply
      ? undefined
      : await reply(astro, p, typed.thread, name, put);
  return astro.redirect(
    `${pagePath(p)}?${new URLSearchParams({ did, secret: name, ...(replied === undefined ? {} : { thread: typed.thread, replied: replied ? "1" : "0" }) })}`,
    303,
  );
}

/** Where a secret is set, in words: for the reply, and for the form that says what the reply will. */
export function whereSet(p: Place, theirs = "theirs"): string {
  const kind = p.kind === "actions" ? "an Actions" : "a Codespaces";
  const l = p.level;
  return l.kind === "user"
    ? `${kind} secret of ${theirs}`
    : l.kind === "organization"
      ? `${kind} secret of ${l.login}`
      : l.environment !== undefined
        ? `a secret of ${l.name}'s ${l.environment} environment`
        : `${kind} secret of ${l.name}`;
}

/**
 * Answer the conversation that asked for the secret, as the person who set it, so the agent hears and carries
 * on (2: the directory names the repository, its Repo takes the comment). A reply that fails, however it does, doesn't undo the save: the page says the secret is set and the reply wasn't posted.
 */
async function reply(
  astro: AstroGlobal,
  p: Place,
  thread: string,
  name: string,
  put: SecretPut,
): Promise<boolean> {
  const m = THREAD.exec(thread);
  if (m === null) return false;
  const held =
    put.heldBack !== undefined && put.heldBack !== null
      ? ` It's held back: the value goes only to ${put.heldBack.hosts.join(", ")}, never into the machine.`
      : "";
  const nowhere =
    put.visibility === "selected" &&
    put.selectedRepositoryIds?.length === 0 &&
    !STANDARD_NAMES.has(name);
  const body = `\`${name}\` is set, as ${whereSet(p)}, by @${astro.locals.me?.name ?? "someone"}.${held} ${nowhere ? "No repository is chosen for it yet, so nobody gets it" : p.kind === "actions" ? "Workflows get it from their next run" : "Agents get it from their next start"}.`;
  try {
    const s: Services = astro.locals.services;
    s.budget.spend("directory repo by name");
    const repo = await repoByName(await s.directory(), m[1]!, m[2]!);
    if (repo === undefined) return false;
    await onRepo(s, "repo comment", (a) =>
      IssuesClient.commentOn(a, repo.id, Number(m[3]), {
        body,
        mentions: [],
        mentionedTeams: [],
      }),
    );
    return true;
  } catch (e) {
    console.error(failureLine("secret set, its reply not posted", e));
    return false;
  }
}

/** Whether the list asks about deleting one, or says that it's done: never of Claude's, or Remote Control's, credentials. */
function endingOne({ searchParams: q }: URL): boolean {
  const name =
    q.get("did") === "deleted"
      ? q.get("secret")
      : q.get("confirm") === "delete"
        ? q.get("name")
        : null;
  return name !== null && !STANDARD_NAMES.has(name) && name !== LOGIN_NAME;
}

/** The secret asked about or just deleted has its agents named; with neither, those deleted in the last day do. */
async function copiesOf(
  s: Services,
  p: Place,
  url: URL,
): Promise<Pick<ListView, "lately" | "running">> {
  const q = url.searchParams;
  if (endingOne(url)) {
    // Once it's deleted, whoever ended the agents comes back to this address, and still has to know which they were.
    const at =
      q.get("did") === "deleted"
        ? (await deletedLately(s, p)).find((x) => x.name === q.get("secret"))
            ?.at
        : undefined;
    return {
      lately: [],
      running: await stillRunning(
        s,
        p,
        at === undefined ? undefined : { first: at, last: at },
      ),
    };
  }
  // A Claude credential's own delete says all there is to say of it, with no other's beside it.
  if (q.get("did") === "deleted" || q.get("confirm") === "delete")
    return { lately: [], running: undefined };
  const lately = await deletedLately(s, p);
  return {
    lately,
    running:
      lately[0] === undefined
        ? undefined
        : await stillRunning(s, p, {
            first: lately.at(-1)?.at ?? lately[0].at,
            last: lately[0].at,
          }),
  };
}

/** The page for `mode`: a redirect or a 404, or what to show. */
export async function secretsPage(
  astro: AstroGlobal,
  p: Place,
  asked: Mode,
): Promise<Response | View> {
  // Someone who may only read the names, at a form's address (an agent's link, say), gets the list, which
  // says who may change them.
  const mode: Mode = p.mayChange ? asked : { kind: "list" };
  if (mode !== asked && asked.kind !== "list") astro.response.status = 403;
  const s = astro.locals.services;
  const post =
    astro.request.method === "POST"
      ? await astro.request.formData()
      : undefined;
  if (mode.kind === "list") {
    let failed: string | undefined;
    if (post !== undefined && text(post, "action") === "end-sessions") {
      const { ended, not } = await endSessions(
        s,
        post
          .getAll("agent")
          .filter(
            (x): x is string =>
              typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x),
          ),
      );
      // Back to what it was asked from: what was just deleted, or the day's.
      const q = astro.url.searchParams;
      const secret = q.get("did") === "deleted" ? q.get("secret") : null;
      const back = new URLSearchParams([
        ...(secret === null
          ? []
          : [
              ["did", "deleted"],
              ["secret", secret],
            ]),
        ...(ended === 0 ? [] : [["ended", String(ended)]]),
        ...not.map((login) => ["not", login]),
      ]);
      return astro.redirect(
        `${pagePath(p)}${back.size === 0 ? "" : `?${back.toString()}`}`,
        303,
      );
    }
    if (post !== undefined && text(post, "action") === "delete") {
      const name = text(post, "name");
      try {
        await deleteSecret(s, p, name);
        return astro.redirect(
          `${pagePath(p)}?${new URLSearchParams({ did: "deleted", secret: name })}`,
          303,
        );
      } catch (e) {
        if (!(e instanceof HttpError) || e.status >= 500) throw e;
        failed =
          e.status === 403
            ? refused403(p, e)
            : e.status === 404
              ? `There's no secret ${name} here now.`
              : sentence(e.message);
        astro.response.status = e.status;
      }
    }
    try {
      const [secrets, fromOrg, { lately, running }] = await Promise.all([
        listSecrets(s, p),
        orgSecrets(s, p),
        copiesOf(s, p, astro.url),
      ]);
      // Asked about one that's gone, as Back does after a delete: there's nothing to ask, and the page alone says
      // which were deleted lately and who may still have them (githost#1072).
      const q = astro.url.searchParams;
      const asked = q.get("confirm") === "delete" ? q.get("name") : null;
      if (
        asked !== null &&
        failed === undefined &&
        !secrets.some((x) => x.name === asked)
      )
        return astro.redirect(pagePath(p), 303);
      return { mode: "list", secrets, fromOrg, lately, running, failed };
    } catch (e) {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return astro.rewrite("/404");
      throw e;
    }
  }
  if (post !== undefined) return save(astro, p, mode, post);
  try {
    if (mode.kind === "new") {
      const q = astro.url.searchParams;
      const typed = fresh(p, q);
      if (typed.name !== "" && nameRefused(p, typed.name) === undefined)
        if ((await getSecret(s, p, typed.name)) !== undefined)
          return astro.redirect(itsForm(p, typed.name, q), 303);
      return await formView(astro, p, typed, {});
    }
    const secret = await getSecret(s, p, mode.name);
    if (secret === undefined) return astro.rewrite("/404");
    return await editView(astro, p, secret);
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return astro.rewrite("/404");
    throw e;
  }
}

/**
 * Which page a route's rest names, as GitHub addresses them: at a person's level `""`, `secrets/new` and
 * `secrets/NAME/edit`; elsewhere `""`, `new` and `NAME`. Undefined: no such page.
 */
export function modeOf(
  user: boolean,
  rest: string | undefined,
): Mode | undefined {
  const parts = (rest ?? "").split("/").filter((x) => x !== "");
  const name = (s: string | undefined) =>
    s !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)
      ? s.toUpperCase()
      : undefined;
  if (parts.length === 0) return { kind: "list" };
  if (user) {
    if (parts[0] !== "secrets") return undefined;
    if (parts.length === 2 && parts[1] === "new") return { kind: "new" };
    const n = name(parts[1]);
    return parts.length === 3 && parts[2] === "edit" && n !== undefined
      ? { kind: "edit", name: n }
      : undefined;
  }
  if (parts.length !== 1) return undefined;
  if (parts[0] === "new") return { kind: "new" };
  const n = name(parts[0]);
  return n === undefined ? undefined : { kind: "edit", name: n };
}

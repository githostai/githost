// An organization's audit log as its owners read it (Settings › Audit log), and a person's own as they do
// (Settings › Security log): the Tenant's GET /audit on the viewer's seal, newest first, each entry put in
// words. The Tenant refuses anyone but an owner, so a page never shows it to a member, nor a person's to
// anyone else.
//
// The Tenant names everyone and every team an entry names: as they were called then, or as now where
// the log kept no name, and a Project by its title as now. Where neither is there (a team or a Project
// since deleted, a directory that didn't answer), the sentence says the number.
//
// Bounds, in subrequests: auditOf 1 (the Tenant), whoseActs 1 (the directory).

import { accountByLogin, agentsNamedEver } from "@githost/directory/read";
import { modelLabel } from "@githost/lib/agent-model";
import type * as Audit from "@githost/lib/audit";
import { parseKeyId, readPlace } from "@githost/lib/key-place";
import * as SecretPlace from "@githost/lib/secret-place";
import type * as Issues from "@githost/repo/issues";
import { bypassParts } from "@githost/repo/merge-bypass";
import * as Tenant from "@githost/repo/tenant";
import {
  actionsPath,
  agentPath,
  repoPath,
  settingsPath,
  whoDid,
} from "../format.ts";
import { branch, isRuleOff, ruleWords } from "./rule-words.ts";
import { callText, headerText } from "../keys-form.ts";
import type { Services } from "../services/request";

/** Entries a page lists. */
export const AUDIT_PAGE = 50;

/** The `what`s and `why`s a page filters by: short fixed words. */
export const auditWord = (w: string): boolean => /^[a-z][a-z-]{0,39}$/.test(w);

/** The saved key a log's address asks for alone, by its id (`?key=r12.3`); null where it asks for none. */
export function askedKey(url: URL): string | null {
  const key = url.searchParams.get("key") ?? "";
  return parseKeyId(key) === undefined ? null : key;
}

/** The secret a log's address asks for alone (`?secret=r12/codespaces/NPM_TOKEN`); undefined where it asks for none. */
export const askedSecret = (url: URL): SecretPlace.Place | undefined =>
  SecretPlace.parse(url.searchParams.get("secret") ?? "");

/** The one saved key or secret a log is narrowed to. */
export interface OneOf {
  /** What the page's address calls it, and has for it. */
  readonly param: "key" | "secret";
  readonly value: string;
  /** What it's called: a key as its entries call it. */
  readonly name: string;
}

/** The key or the secret the address asks for, in words; `items`, the page's entries, which know its repository's name. */
export function oneAsked(
  url: URL,
  items: readonly Pick<AuditRow, "on">[],
): OneOf | null {
  const on = items[0]?.on;
  const secret = askedSecret(url);
  if (secret !== undefined)
    return {
      param: "secret",
      value: SecretPlace.format(secret),
      name: `the ${secretFor({ for: secret.for, environment: secret.environment ?? null })} ${secret.name}${on === undefined ? "" : ` in ${on}`}`,
    };
  const key = askedKey(url);
  return key === null
    ? null
    : { param: "key", value: key, name: on ?? "that key" };
}

/** What a page with no entries says. The log is looked through a stretch at a time, so a kind of change can be further back. */
export function emptyWords(q: {
  readonly first: boolean;
  readonly narrowed: boolean;
  readonly more: boolean;
  /** Whose acts alone are asked for, as the page calls them. */
  readonly by: string | null;
  /** One saved key or secret alone is asked for. */
  readonly of: OneOf | null;
}): string {
  if (q.more) return "None in this part of the log. Next looks further back.";
  if (!q.first) return "No earlier entries.";
  if (q.of !== null) {
    if (q.narrowed) return `Nothing like that happened to ${q.of.name}.`;
    return q.by === null
      ? `This log has nothing about ${q.of.name}.`
      : `${q.by} changed nothing about ${q.of.name}.`;
  }
  if (q.by !== null)
    return q.narrowed
      ? `${q.by} changed nothing of this kind.`
      : `${q.by} changed nothing that this log keeps.`;
  return q.narrowed ? "None of this kind." : "Nothing recorded yet.";
}

/** Whose acts a page shows. */
export interface Whose {
  readonly id: number;
  readonly login: string;
  /** When it was retired, where it's an agent that was. */
  readonly retiredAt: number | undefined;
  /** It's the one that goes by the login now, or did last: the one its page is about. */
  readonly isLatest: boolean;
  /** The other agents that have had the same name, the one at work first and then the latest retired. */
  readonly others: readonly {
    readonly id: number;
    readonly retiredAt: number | undefined;
  }[];
}

/**
 * Whose acts a page shows: a person or an agent, retired ones too, by the login in `?by=`; null when nobody goes by it.
 * Of agents that had one name, the one whose id is `id`, else the one at work, else the latest.
 */
export async function whoseActs(
  s: Services,
  login: string,
  id: number | null,
): Promise<Whose | null> {
  const directory = await s.directory();
  s.budget.spend("directory account by login");
  if (!login.includes("/")) {
    const person = await accountByLogin(directory, login);
    return person === undefined
      ? null
      : {
          id: person.id,
          login: person.login,
          retiredAt: undefined,
          isLatest: true,
          others: [],
        };
  }
  const all = await agentsNamedEver(directory, login);
  const [latest] = all;
  if (latest === undefined) return null;
  const one = all.find((a) => a.id === id) ?? latest;
  return {
    id: one.id,
    login: one.login,
    retiredAt: one.retiredAt,
    isLatest: one === latest,
    others: all.filter((a) => a !== one),
  };
}

/** The login and id a log's address asks for: `?by=`, and `&id=` for one of several agents that had one name. */
export function askedFor(url: URL): {
  readonly login: string;
  readonly id: number | null;
} {
  const id = Number(url.searchParams.get("id") ?? "");
  return {
    login: (url.searchParams.get("by") ?? "").trim(),
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
  };
}

/** The address of a log narrowed by `name` too, keeping whose acts and which key or secret it shows; null: by no kind. */
export function narrowedTo(
  url: URL,
  name: "what" | "why" | null,
  word = "",
): string {
  const q = new URLSearchParams();
  const { login, id } = askedFor(url);
  if (login !== "") q.set("by", login);
  if (login !== "" && id !== null) q.set("id", String(id));
  const one = oneAsked(url, []);
  if (one !== null) q.set(one.param, one.value);
  if (name !== null) q.set(name, word);
  return `${url.pathname}?${q.toString()}`;
}

/** One entry as the list shows it. */
export interface AuditRow {
  readonly seq: number;
  readonly at: number;
  /** Who, by the name they had then; null for nobody (a date passing). */
  readonly by: string | null;
  readonly admin: boolean;
  /** Why a site administrator made it, in their words; null where they gave no reason, or none made it. */
  readonly reason: string | null;
  /** What a person did it through, where it wasn't a page they signed in to; null for that, and for an agent. */
  readonly through: string | null;
  /** The page where what stands can be changed or ended; null where nothing stands, or no page has it. */
  readonly place: { readonly href: string; readonly label: string } | null;
  /** The kind of change (Audit.What), the filter's word, and it in words. */
  readonly what: string;
  readonly whatWords: string;
  /** What it followed from (Audit.Why), the filter's word, and it in words; null when someone did it directly. */
  readonly why: string | null;
  readonly whyWords: string | null;
  /** What it was to: `routing`, `routing/app`, `mona`, `agent 41`. */
  readonly on: string;
  /** Whose access, when it's someone's: `mona`, `everyone in routing`, `team 3`. */
  readonly who: string | null;
  /** What happened, as one sentence an owner reads without the field names: "ines gave rhea Write on geo/atlas". */
  readonly sentence: string;
  /** What moved, field by field, in words: the entry keeps its whole state, the page shows the part that moved. */
  readonly changes: readonly AuditChange[];
}

/** One field that moved: its name and both sides in words ("—" where it wasn't there). */
export interface AuditChange {
  readonly name: string;
  readonly before: AuditValue;
  readonly after: AuditValue;
}

/** A value in words, or a moment the page writes with Time, in its reader's zone. */
export type AuditValue = string | { readonly at: number };

/** Each kind of change in words, and `export`, which githost no longer writes and a log may still hold. */
const WHAT: Readonly<Record<Audit.What | "export", string>> = {
  repository: "repository",
  project: "project",
  restore: "restore",
  account: "account",
  role: "role",
  "shut-out": "shut out",
  "role-below": "roles below an agent",
  member: "membership",
  "base-role": "base permissions",
  team: "team",
  "team-member": "team membership",
  invitation: "invitation",
  grant: "agent's grant",
  "may-start": "whether an agent may start agents",
  token: "token",
  key: "key",
  "key-use": "who may use a key",
  secret: "secret",
  "secret-use": "secret access",
  variable: "environment's variable",
  mods: "mods",
  "computer-use": "who may start agents on a computer",
  codespaces: "who may use codespaces",
  codespace: "codespace",
  "computer-workflows": "which repositories' workflows a computer runs",
  "workflow-calls": "whether other repositories may call its workflows",
  workflow: "workflow turned off or on",
  "writers-bring": "whether people may bring their own agents",
  block: "blocked",
  computer: "computer",
  "computer-name": "what a computer is called",
  "computer-update": "a computer's githost-runner updated",
  "computer-keep-updated": "whether a computer keeps itself up to date",
  "computer-offered-update": "a githost-runner offered to a computer",
  rule: "branch or environment rule",
  bypass: "branch rule skipped",
  "push-protection-bypass": "push protection bypassed",
  import: "issue imported from a file",
  "github-import": "issues and pull requests copied from GitHub",
  webhook: "webhook",
  visibility: "visibility",
  owner: "owner",
  agent: "agent",
  stop: "suspension",
  funds: "budget",
  creator: "creator",
  goal: "goal",
  "sign-in": "sign-in",
  "sign-in-method": "way to sign in",
  "site-admin": "site administrator",
  app: "connected app",
  model: "model",
  machine: "agent's machine",
  export: "backup",
  run: "workflow run",
  issue: "issue",
};

/** What a change followed from, in words; null where the entry says it already. */
const WHY: Readonly<Record<Audit.Why, string | null>> = {
  "already-there": "already there when recording began",
  restored: "put back as it was earlier",
  "during-upgrade": "while githost was being upgraded",
  "no-owner": "as no owner could act",
  "organization-made": "as the organization was made",
  "repository-made": "as the repository was made",
  // In entries reach's 0019 and 0020 migrations wrote; nothing writes it now.
  "chain-roles-removed": "chain roles taken back",
  "repository-purged": "as the repository was purged",
  "account-purged": "as the account was removed for good",
  "repository-transferred": "with a transfer",
  "organization-over": "as its deleted organization's 90 days ended",
  "window-ended": "as the 90 days it could be restored in ended",
  "codespace-kept": "as it had been asleep for as long as its person keeps one",
  "with-repository": "with the repository it belongs to",
  "with-parent": "with the repository it was forked from",
  "maker-shut-out": "as its maker was shut out",
  "maker-left": "as its maker left the organization",
  "maker-demoted": "as its maker is no longer an owner of the organization",
  "token-ended": "as the token it was added with ended",
  "maker-token-revoked": "as the token or app it was made with was revoked",
  "maker-not-admin": "as its maker can no longer act as a site administrator",
  "adder-gone": "as whoever added it can no longer add one there",
  "org-deleted": "as the organization was deleted",
  "adopted-above": "as somebody took over an agent above it",
  merged: "as they merged the pull request that shows it",
  "changes-asked":
    "as they asked for changes on the pull request that shows it",
  "stopped-above": "with everyone it works with",
  "started-above": "with everyone it works with",
  "team-deleted": "as its team was deleted",
  "account-removed": "as that account was removed",
  "writers-said-no":
    "as its organization stopped people bringing their own agents",
  blocked: "as they were blocked",
  retired: "as the agent was retired",
  "agent-retired": "as the agent was retired",
  "member-left": "as they left the organization",
  "agent-ended": "as the agent was revoked or retired",
  budget: "as its budget ran out",
  "supervisor-stopped": "as its supervisor was stopped",
  "start-undone": "as its start was undone",
  "project-made": "as its creator made the Project",
  "project-creator": "as the Project's creator",
  "withdrawn-above": "as access above it was taken back",
  "revoked-above": "as access above it was taken back",
  "access-set": "as its access was written down",
  "made-by-agent": "as the agent was made",
  "program-started": "as a program was started",
  granted: "as its grant names them",
  "key-deleted": "as the key was deleted",
  reassigned: "as it was moved",
  // The budget, and whose the money was, are under it.
  "budget-moved": null,
  "instance-claimed": "as this instance was set up",
  "app-gave-back": "as the app ended it",
  "credential-reused": "as a code or token of the app's was used twice",
  "sign-in-link": "with an administrator's sign-in link",
  joined: "on joining",
  "credential-leaked": "as it was found somewhere it shouldn't be",
};

const hasWords = <K extends string>(
  words: Readonly<Record<K, unknown>>,
  word: string,
): word is K => Object.hasOwn(words, word);

/** A kind of change in words; one this version doesn't know reads as its word. */
export const whatWords = (what: string): string =>
  hasWords(WHAT, what) ? WHAT[what] : what;

/** What a change followed from, in words: null where the entry says it already. */
export const whyWords = (why: string): string | null =>
  hasWords(WHY, why) ? WHY[why] : why;

/** A provider's name (auth's providers); one not listed reads as its id. */
const PROVIDER: Readonly<Record<string, string>> = {
  github: "GitHub",
  google: "Google",
  oidc: "single sign-on",
};

/** What someone did in an agent's machine (Audit's `machine`), before whose it is. */
const MACHINE: Readonly<Record<string, string>> = {
  open: "opened the files in",
  shell: "opened a shell in",
  closed: "closed a shell in",
  take: "took a file out of",
  put: "put a file in",
};

/** A site's name from an app's metadata URL: what an entry holds of an app, since its own name for itself is anyone's. */
function siteOf(client: unknown): string {
  const text = String(client);
  return URL.canParse(text) ? new URL(text).host : text;
}

/** A role as people say it: "write" is Write. */
const roleWord = (v: unknown): string | undefined =>
  typeof v === "string" && v !== ""
    ? v.charAt(0).toUpperCase() + v.slice(1).replace(/-/g, " ")
    : undefined;

/** Who an organization lets use codespaces, in words. */
const CODESPACES: Readonly<Record<string, string>> = {
  disabled: "nobody",
  selected_members: "the people it chose",
  all_members: "all members",
  all_members_and_outside_collaborators: "everyone with access",
};
const codespacesWord = (st: Audit.State | null): string => {
  const v = st?.["visibility"];
  return (typeof v === "string" ? CODESPACES[v] : undefined) ?? "someone else";
};

/** Each field's name in words; one not listed reads as its own word, split at its capitals. */
const FIELD: Readonly<Record<string, string>> = {
  role: "Role",
  refs: "Branches",
  paths: "Folders",
  expiresAt: "Expires",
  wasAt: "As it was at",
  visibility: "Visibility",
  state: "State",
  pattern: "Branches",
  base: "Base permissions",
  permissions: "Permissions",
  scopes: "Permissions",
  repos: "Repositories",
  grant: "Grant",
  mayStart: "May start agents",
  makesRepos: "Can make repositories",
  repositories: "Repositories",
  full: "Access",
  allotted: "Budget",
  recorded: "Recorded",
  shutOut: "Shut out",
  givenBy: "Given by",
  givenAt: "Given",
  savedBy: "Saved by",
  savedAt: "Saved",
  where: "Sent to",
  headers: "Sent as",
  calls: "Requests",
  sentDespite: "Saved though it looked like a key for",
  mayPassOn: "May pass it on",
  agents: "Agents that get it",
  host: "Sends to",
  hasSecret: "Signed with a secret",
  insecureSsl: "Skips the SSL check",
};
/** What a mod's own fields are called: a permission it holds is a mod's, not a token's. */
const MODS_FIELD: Readonly<Record<string, string>> = {
  permissions: "Mods may",
  starts: "Can start",
  commit: "Commit",
  pull: "Pull request",
};
/** Where a secret goes, as a sentence says it (`for`). */
const secretFor = (st: Audit.State | null): string =>
  typeof st?.["environment"] === "string"
    ? `${st["environment"]} secret`
    : st?.["for"] === "actions"
      ? "Actions secret"
      : st?.["for"] === "mods"
        ? "mods secret"
        : "Codespaces secret";
/** Which repositories or agents get a secret, in words. */
const SECRET_REACH: Readonly<Record<string, string>> = {
  all: "all repositories",
  private: "private repositories",
  selected: "selected repositories",
  none: "none",
};
const SECRET_AGENTS: Readonly<Record<string, string>> = {
  all: "all of them",
  selected: "selected agents",
  none: "none",
};
/** A goal's states in words (auth's goal.ts); one not listed reads as its own word. */
const GOAL_STATE: Readonly<Record<string, string>> = {
  working: "working on it",
  says_done: "says it's done",
  idle: "resting",
  done: "done",
  cleared: "cleared",
};
/** What says which models an agent may start others on: its switch, and its grant in entries from before roles decided. */
const STARTS_ON: ReadonlySet<string> = new Set(["may-start", "grant"]);
/** Their own words for a field, where another kind's differ: a choice's effort is what it runs at. */
const STARTS_FIELD: Readonly<Record<string, string>> = {
  models: "Models it may give them",
  effort: "Highest effort it may give them",
};
const fieldName = (k: string, what = ""): string => {
  // A key's use: the agent that passed it on.
  if (what === "key-use" && k === "from") return "Passed on by";
  const own = STARTS_ON.has(what)
    ? STARTS_FIELD
    : what === "mods"
      ? MODS_FIELD
      : {};
  const known =
    own[k] ??
    (what === "secret" && k === "visibility" ? "Repositories" : FIELD[k]);
  if (known !== undefined) return known;
  const spaced = k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** A grant's permissions in words, the widest first: "write contents, issues; read checks". */
function scopeWords(v: object): string {
  const at = (level: string): string =>
    Object.entries(v)
      .filter(([, l]) => l === level)
      .map(([name]) => name.replace(/_/g, " "))
      .join(", ");
  const levels = ["write", "read"].filter((l) => at(l) !== "");
  return levels.length === 0
    ? "none"
    : levels.map((l) => `${l} ${at(l)}`).join("; ");
}

/** An agent a mod's hook starts: by its login, or whichever its event picks (hooks' StartPick). */
function startWords(start: unknown): string {
  if (typeof start !== "object" || start === null) return String(start);
  const globs = (v: unknown): string =>
    Array.isArray(v) ? v.join(" or ") : "";
  return "assignee" in start
    ? `an assigned agent that matches ${globs(start.assignee)}`
    : "reviewer" in start
      ? `a reviewing agent that matches ${globs(start.reviewer)}`
      : "";
}

/** The repositories a grant reaches: every one, or how many, since the entry keeps only their ids. */
const reposWords = (v: readonly unknown[]): string =>
  v.length === 1 ? "1 repository" : `${String(v.length)} repositories`;

/**
 * An agent's grant as its own fields, in the place of the one field the entry keeps it in. Null, an
 * agent with no grant of its own, stays the one field.
 */
function grantOpened(state: Audit.State | null): Audit.State | null {
  const g: unknown = state?.["grant"];
  return typeof g === "object" && g !== null ? { ...g } : state;
}

/**
 * A key's state with where it may go in words, each part a field of its own: the hosts, how it's sent, and the
 * requests it may go with. So a change to one says that one. A place that can't be read stays as it was.
 */
function placeOpened(state: Audit.State | null): Audit.State | null {
  const place = state === null ? "" : readPlace(state["where"]);
  if (typeof place === "string") return state;
  return {
    ...state,
    where: place.hosts,
    headers: place.headers.map(headerText).join(" or "),
    calls: place.calls === null ? "any" : place.calls.map(callText).join(", "),
  };
}

/** How a list of repositories moved, where its length alone wouldn't say: "3 repositories (1 added, 1 taken off)". */
function reposMoved(before: unknown, after: readonly unknown[]): string {
  if (!Array.isArray(before)) return reposWords(after);
  const added = after.filter((id) => !before.includes(id)).length;
  const off = before.filter((id) => !after.includes(id)).length;
  const how = [
    ...(added > 0 ? [`${String(added)} added`] : []),
    ...(off > 0 ? [`${String(off)} taken off`] : []),
  ].join(", ");
  return `${reposWords(after)}${how === "" ? "" : ` (${how})`}`;
}

/** A field's value in words: dates as dates, money as dollars, "all" for a limit that isn't one. */
function valueWords(
  k: string,
  v: unknown,
  named: (id: number) => string,
  what = "",
): AuditValue {
  // What an agent may start others on: any, left out; models by their names.
  if (STARTS_ON.has(what) && (k === "models" || k === "effort")) {
    if (v === undefined || v === null) return "any";
    if (Array.isArray(v))
      return v.length === 0
        ? "none"
        : v.map((m) => modelLabel(String(m))).join(", ");
  }
  if (v === undefined) return "—";
  if (what === "webhook" && Array.isArray(v) && v.includes("*"))
    return "everything";
  if (what === "secret" && typeof v === "string") {
    if (k === "visibility") return SECRET_REACH[v] ?? v;
    if (k === "agents") return SECRET_AGENTS[v] ?? v;
  }
  // Where a held-back secret goes: the hosts. None: the machine or the job gets the value itself.
  if (what === "secret" && k === "where")
    return v !== null && typeof v === "object" && "hosts" in v
      ? valueWords("hosts", v.hosts, named)
      : "wherever its machines send it";
  if (what === "mods") {
    if (k === "permissions" && typeof v === "object" && v !== null)
      return scopeWords(v);
    if (k === "starts" && Array.isArray(v))
      return v.length === 0 ? "no agents" : v.map(startWords).join(", ");
    if (k === "commit" && typeof v === "string") return v.slice(0, 7);
    if (k === "pull") return typeof v === "number" ? `#${String(v)}` : "none";
  }
  // A personal token's reach, in the Tokens page's words: everything its person can do, or what's listed.
  if (what === "token" && k === "full" && typeof v === "boolean")
    return v ? "full access" : "fine-grained";
  if (k === "rule") return ruleWords(v);
  if ((k === "pattern" || k === "refs") && typeof v === "string")
    return branch(v);
  if (k === "refs" && Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.length === 0 ? "none" : v.map(branch).join(", ");
  // A grant's scopes, and a fine-grained token's permissions: "write issues; read contents".
  if (
    (k === "scopes" || k === "permissions") &&
    typeof v === "object" &&
    v !== null
  )
    return scopeWords(v);
  if (k === "repos") return Array.isArray(v) ? reposWords(v) : "every one";
  if (k === "grant" && v === null) return "none of its own";
  if (v === null) return k === "refs" || k === "paths" ? "all" : "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  // A moment: the page writes it in the reader's zone.
  if (
    typeof v === "number" &&
    (k.endsWith("At") ||
      k === "until" ||
      (what === "funds" && k === "recorded"))
  )
    return { at: v };
  // Who gave or saved what stood (a key's `givenBy`) or passed it on, or whose budget money moved between: an account.
  if (
    typeof v === "number" &&
    (k.endsWith("By") ||
      (k === "from" && (what === "funds" || what === "key-use")))
  )
    return named(v);
  // The agents a page of a withdrawal reached (role-below), by name.
  if (k === "accounts" && Array.isArray(v))
    return v.length === 0
      ? "none"
      : v
          .map((id) => (typeof id === "number" ? named(id) : String(id)))
          .join(", ");
  if (typeof v === "number" && k === "allotted")
    return `$${(v / 1e6).toFixed(2)}`;
  if (what === "goal" && k === "state" && typeof v === "string")
    return GOAL_STATE[v] ?? v;
  if (typeof v === "string")
    return k === "role" || k === "base" ? (roleWord(v) ?? v) : v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.length === 0 ? "none" : v.join(", ");
  return JSON.stringify(v);
}

/** What a push went past, by the entry's names for a rule's parts; one not listed reads as its own words. */
const SKIPPED: Readonly<Record<string, string>> = {
  pull_request: "changes only through a pull request",
  non_fast_forward: "no force pushes",
  creation: "who may create it",
  update: "a lock",
  deletion: "no deleting",
  required_linear_history: "no merge commits",
  ended_work: "ended work stays as it was saved",
  required_status_checks: "required checks",
};

/** A rule's part a merge went past, as the entry keeps it (Issues.Bypass): the merge gate's words for it. */
const isBlocker = (v: unknown): v is { rule: string; reason: string } =>
  typeof v === "object" &&
  v !== null &&
  "rule" in v &&
  typeof v.rule === "string" &&
  "reason" in v &&
  typeof v.reason === "string";
const isCheck = (v: unknown): v is Issues.Bypass["checks"][number] =>
  typeof v === "object" &&
  v !== null &&
  "context" in v &&
  typeof v.context === "string" &&
  "state" in v &&
  typeof v.state === "string";

/**
 * A skipped branch rule's own fields: the branch, what was skipped (a merge's in the pull request's own words),
 * the pull request, and the commits the branch moved between.
 */
function skippedOf(
  before: Audit.State | null,
  after: Audit.State,
): AuditChange[] {
  const list = (k: string): readonly unknown[] => {
    const v = after[k];
    return Array.isArray(v) ? v : [];
  };
  const blockers = list("blockers").filter(isBlocker);
  const parts =
    blockers.length > 0
      ? bypassParts({
          pattern: null,
          skipped: blockers,
          checks: list("checks").filter(isCheck),
        }).map((p) => p.replace(/`/g, ""))
      : list("skipped").map(
          (s) => SKIPPED[String(s)] ?? String(s).replace(/_/g, " "),
        );
  const oid = (st: Audit.State | null): string => {
    const v = st?.["oid"];
    return typeof v === "string" && !/^0*$/.test(v) ? v.slice(0, 7) : "—";
  };
  return [
    ...(typeof after["ref"] === "string"
      ? [{ name: "Branch", before: "—", after: branch(after["ref"]) }]
      : []),
    { name: "Skipped", before: "—", after: parts.join(", ") },
    ...(typeof after["pull"] === "number"
      ? [
          {
            name: "Pull request",
            before: "—",
            after: `#${String(after["pull"])}`,
          },
        ]
      : []),
    { name: "Commit", before: oid(before), after: oid(after) },
  ];
}

/** Ids an owner can't act on (a token's, who made it by number): the entry keeps them, the page doesn't show them. */
const UNSHOWN = new Set([
  "token",
  "madeBy",
  "agentsOrg",
  "madeAgents",
  "id",
  "owner",
  "creator",
  "chain",
  "ownerId",
  "app",
  "client",
  "resource",
  "session",
  "identity",
  "provider",
  "issuer",
]);
/** Words that say a field sets no limit: worth showing when they changed, not when something was given or taken whole. */
const NO_LIMIT = new Set(["all", "none", "no", "{}", "[]", "—"]);

/** Kinds whose sentence says all of them. */
const SAID = new Set([
  "secret-use",
  "variable",
  "sign-in",
  "sign-in-method",
  "site-admin",
  "machine",
  "export",
  "shut-out",
  "owner",
  "computer",
  "computer-name",
  "computer-update",
  "computer-keep-updated",
  "computer-offered-update",
  "computer-use",
  "computer-workflows",
  "workflow",
]);

/** The dates an agent's own entry gets as it ends, and loses as it's restored. */
/** After the id of an account deleted since the entry: its name went with it (githost#435). */
const SINCE_DELETED = " (since deleted)";

const ENDINGS = [
  { field: "retiredAt", ended: "retired" },
  { field: "revokedAt", ended: "revoked" },
] as const;

/** Whether a budget went down: its `from` is then where the money went back to. */
const lowered = (before: Audit.State | null, after: Audit.State): boolean =>
  typeof before?.["allotted"] === "number" &&
  typeof after["allotted"] === "number" &&
  after["allotted"] < before["allotted"];

/**
 * The fields that moved between two states, in the order the later one has them. Where the whole of
 * it was given or taken (one side is none), only its limits show: the role is in the sentence, and
 * a field with no limit says nothing.
 */
function changesOf(
  what: string,
  was: Audit.State | null,
  is: Audit.State | null,
  named: (id: number) => string,
): AuditChange[] {
  // A stop's sentence says it all: its mark is who and when, which the entry has.
  if (what === "stop") return [];
  // All of it is in the sentence.
  if (SAID.has(what)) return [];
  const opened = what === "key" ? placeOpened : grantOpened;
  const before = opened(was);
  const after = opened(is);
  if (what === "bypass" && after !== null) return skippedOf(before, after);
  // Taken away whole, or a repository made (its sentence says it and how visible): nothing below.
  if (after === null || (what === "repository" && before === null)) return [];
  const whole = before === null;
  const keys = [
    ...new Set([...Object.keys(after), ...Object.keys(before ?? {})]),
  ];
  return (
    keys
      .filter(
        (k) =>
          !UNSHOWN.has(k) &&
          JSON.stringify(before?.[k]) !== JSON.stringify(after[k]),
      )
      .filter((k) => !whole || (k !== "role" && k !== "base"))
      // Its sentence says an agent retired or was revoked, and the entry when.
      .filter((k) => what !== "agent" || !ENDINGS.some((e) => e.field === k))
      // A team membership's sentence says it was given or taken: "member" adds nothing.
      .filter((k) => what !== "team-member" || k !== "member")
      // So is a token's name, unless that's what changed.
      .filter((k) => what !== "token" || k !== "name" || !whole)
      // A secret's name and use are in its sentence, and so is a new value.
      .filter(
        (k) =>
          what !== "secret" ||
          k === "visibility" ||
          k === "agents" ||
          k === "where",
      )
      // How many times a key has changed, its saver's home and the id it had before a backup aren't a reader's.
      .filter(
        (k) =>
          what !== "key" ||
          (k !== "version" && k !== "saverHome" && k !== "restoredFrom"),
      )
      // A restore by a bookmark doesn't know its moment.
      .filter((k) => what !== "restore" || after[k] !== null)
      // Its file's name is in its sentence, and the commit says which version of the file.
      .filter(
        (k) =>
          what !== "mods" || (k !== "name" && k !== "file" && k !== "declared"),
      )
      // Where a budget's money came from, when that's another budget: its ledger's own words for the row aren't
      // a reader's.
      .filter(
        (k) =>
          what !== "funds" ||
          (k !== "kind" &&
            k !== "entry" &&
            (k !== "from" || after[k] !== null)),
      )
      // Where issues were copied from is in its sentence.
      .filter((k) => what !== "github-import" || k !== "from")
      // Where a webhook sends is in its sentence, and its number and count of edits aren't a reader's.
      .filter(
        (k) =>
          what !== "webhook" ||
          (k !== "webhookId" && k !== "version" && !(whole && k === "host")),
      )
      // A rule's branches are in its sentence.
      .filter(
        (k) =>
          what !== "rule" ||
          (k !== "pattern" && k !== "refs" && k !== "environment"),
      )
      .map((k) => ({
        name:
          what === "funds" && k === "from" && lowered(before, after)
            ? "Returned to"
            : fieldName(k, what),
        before: before === null ? "—" : valueWords(k, before[k], named, what),
        after:
          k === "repos" && Array.isArray(after[k])
            ? reposMoved(before?.[k], after[k])
            : valueWords(k, after[k], named, what),
      }))
      .filter(
        (c) => !whole || typeof c.after !== "string" || !NO_LIMIT.has(c.after),
      )
  );
}

/** A workflow by its file, which is its own: its name is whatever that file says. */
const workflowFile = (s: Audit.State | null): string => {
  const path = s?.["path"];
  return typeof path === "string" ? path.slice(path.lastIndexOf("/") + 1) : "";
};

/**
 * One sentence for an entry: who did what to whose access, on what. Given (no state before), taken
 * (none after) or changed. The kinds owners meet most say it in their own words; any other says it
 * in the kind's word, and the fields under it spell out what moved.
 */
function sentenceOf(
  r: Omit<AuditRow, "sentence" | "changes">,
  before: Audit.State | null,
  after: Audit.State | null,
  accepted: boolean,
  named: (id: number) => string,
  /** The account that did it. */
  byId: number | null,
  /** Who reads it: they're "you" in it. */
  viewer: string | null,
  /** The email of the way to sign in it's about. */
  email: string | null,
): string {
  const me = (name: string | null): boolean =>
    name !== null && whoDid(name, viewer) === "you";
  /** An administrator's link was used: whoever had it, whose name nobody knows until they're in. */
  const linkUsed = r.why === "sign-in-link";
  const by =
    r.by === null ? (linkUsed ? "Somebody" : "githost") : whoDid(r.by, viewer);
  const whom = r.who ?? r.on;
  /** Whose access, after a verb: "yourself" where the reader did it to themselves. */
  const who = me(whom) ? (me(r.by) ? "yourself" : "you") : whom;
  /** Whose access, leading a sentence. */
  const they = me(whom) ? "you" : whom;
  const whose = me(whom)
    ? "your"
    : whom.endsWith(SINCE_DELETED)
      ? `${whom.slice(0, -SINCE_DELETED.length)}'s${SINCE_DELETED}`
      : `${whom}'s`;
  const role = (st: Audit.State | null): string | undefined =>
    roleWord(st?.["role"] ?? st?.["base"]);
  const lower = (st: Audit.State | null, or: string): string =>
    (role(st) ?? or).toLowerCase();
  /** A role as a sentence says it: a person is "a member" or "an owner", but has "read" or "write". */
  const a = (st: Audit.State | null, or: string): string => {
    const w = lower(st, or);
    if (w !== "member" && w !== "owner") return w;
    return (w === "owner" ? "an " : "a ") + w;
  };
  /** Where a secret is kept: a repository, an organization, or the reader's own account. */
  const at = me(r.on) ? "your account" : r.on;
  const made = before === null;
  const gone = after === null;
  /** Written as recording began: it says what stood, since nobody did anything. */
  const stood = r.by === null && r.why === "already-there";
  switch (r.what) {
    case "role":
      if (made && accepted)
        return `${they} got ${role(after) ?? "a role"} on ${r.on} by accepting an invitation`;
      if (made && r.by !== null && r.by === r.who)
        return `${by} gave ${me(r.by) ? "yourself" : "themselves"} ${role(after) ?? "a role"} on ${r.on}`;
      if (made)
        return `${by} gave ${who} ${role(after) ?? "a role"} on ${r.on}`;
      if (gone)
        return `${by} took ${whose} ${role(before) ?? "role"} on ${r.on} away`;
      return role(before) !== role(after)
        ? `${by} changed ${whose} role on ${r.on} from ${role(before) ?? "none"} to ${role(after) ?? "none"}`
        : `${by} changed what ${whose} ${role(after) ?? "role"} on ${r.on} reaches`;
    case "role-below":
      // One page of a withdrawal's cascade: who it reached is in the entry's detail, by name.
      return gone
        ? `${by} took ${whose} role on ${r.on} away, and with it the roles of the agents below`
        : `${by} lowered ${whose} role on ${r.on}, and with it the agents below, to ${role(after) ?? "less"}`;
    case "member":
      if (made && accepted)
        return `${they} joined ${r.on} as ${a(after, "member")} by accepting an invitation`;
      if (made) return `${by} added ${who} to ${r.on} as ${a(after, "member")}`;
      if (gone) return `${by} removed ${who} from ${r.on}`;
      return `${by} made ${who} ${a(after, "member")} of ${r.on}`;
    case "invitation":
      if (made)
        return `${by} invited ${who} to ${r.on} as ${a(after, "member")}`;
      if (gone && accepted) return `${they} accepted an invitation to ${r.on}`;
      // Who ended it: the one invited declined it; anyone else canceled it; nobody, it lapsed.
      if (gone && r.by !== null && r.by === r.who)
        return `${they} declined an invitation to ${r.on}`;
      if (gone && r.by !== null)
        return `${by} canceled ${whose} invitation to ${r.on}`;
      if (gone) return `${whose} invitation to ${r.on} ended`;
      return `${by} changed ${whose} invitation to ${r.on}`;
    case "base-role":
      return made
        ? `${by} set what everyone in ${r.on} gets to ${role(after) ?? "none"}`
        : `${by} changed what everyone in ${r.on} gets from ${role(before) ?? "none"} to ${role(after) ?? "none"}`;
    case "codespaces":
      if (made)
        return `${by} let ${who} use codespaces on ${r.on}'s private repositories`;
      if (gone)
        return `${by} took ${who} off the people ${r.on} lets use codespaces`;
      return `${by} changed who may use codespaces on ${r.on}'s private repositories to ${codespacesWord(after)}`;
    case "codespace":
      // The person's own log has it on the computer, which has no name to say.
      return typeof after?.["org"] === "number"
        ? `${by} stopped ${whose} codespace`
        : `${by} stopped ${whose} codespace on ${r.on}`;
    case "computer": {
      const computer = computerNamed(after ?? before, r.on);
      if (stood) return `${computer} was here`;
      if ((after ?? before)?.["kind"] === "codespace")
        return `${by} ${made ? "made" : "deleted"} ${computer}`;
      // `githost-runner leave`, on the computer's own credential, which says nothing of who typed it.
      return before?.["removedAs"] === "self"
        ? `${computer} was removed, from the computer itself`
        : `${by} ${made ? "added" : "removed"} ${computer}`;
    }
    case "computer-name":
      return `${by} renamed the computer ${quotedName(before)} to ${quotedName(after)}`;
    case "computer-update":
      return `${by} had ${computerNamed(after, r.on)} update githost-runner`;
    case "computer-keep-updated": {
      const computer = computerNamed(after ?? before, r.on);
      return made
        ? `${by} had ${computer} keep githost-runner up to date by itself`
        : `${by} stopped ${computer} updating githost-runner by itself`;
    }
    case "computer-offered-update":
      return `${by} offered ${computerNamed(after, r.on)} githost-runner ${String(after?.["version"])}, since ${who} had it keep itself up to date`;
    case "computer-use": {
      const computer = computerNamed(after ?? before, r.on);
      return made
        ? `${by} let ${who} start agents on ${computer}`
        : `${by} stopped ${who} starting agents on ${computer}`;
    }
    case "computer-workflows": {
      const computer = computerNamed(after ?? before, r.on);
      return made
        ? `${by} let ${whom} run on ${computer}`
        : `${by} stopped ${whom} running on ${computer}`;
    }
    case "block":
      return made ? `${by} blocked ${who}` : `${by} unblocked ${who}`;
    case "workflow-calls":
      return after?.["allowed"] === true
        ? `${by} let the owner's other repositories call ${r.on}'s workflows`
        : `${by} stopped the owner's other repositories calling ${r.on}'s workflows`;
    case "workflow": {
      const file = workflowFile(after ?? before);
      return after?.["state"] === "active"
        ? `${by} turned the workflow ${file} on ${r.on} back on`
        : `${by} turned off the workflow ${file} on ${r.on}`;
    }
    case "writers-bring":
      return after?.["allowed"] === false
        ? `${by} stopped people bringing their own agents to ${r.on}'s private and internal repositories`
        : `${by} let people bring their own agents to ${r.on}'s private and internal repositories`;
    case "repository":
      return made
        ? `${by} made ${typeof after?.["visibility"] === "string" ? `the ${after["visibility"]} repository ` : ""}${r.on}`
        : gone
          ? `${by} deleted ${r.on}`
          : `${by} changed ${r.on}`;
    case "rule": {
      // An environment's: who approves what deploys there, and the rest it asks of a job.
      const environment = (after ?? before)?.["environment"];
      if (typeof environment === "string")
        return made
          ? `${by} added the environment ${environment} to ${r.on}`
          : gone
            ? `${by} deleted the environment ${environment} from ${r.on}`
            : `${by} changed what the environment ${environment} asks for on ${r.on}`;
      const p = (after ?? before)?.["pattern"] ?? (after ?? before)?.["refs"];
      const on = typeof p === "string" ? ` for ${branch(p)}` : "";
      // Turning one off or on changes nothing else in it.
      const wasOff = isRuleOff(before?.["rule"]);
      const nowOff = isRuleOff(after?.["rule"]);
      const did = made
        ? "added"
        : gone
          ? "removed"
          : wasOff === nowOff
            ? "changed"
            : nowOff
              ? "turned off"
              : "turned on";
      return `${by} ${did} a branch rule on ${r.on}${on}`;
    }
    case "secret": {
      const st = after ?? before;
      const secret = `the ${secretFor(st)} ${String(st?.["name"])}`;
      if (stood) return `${they} had ${secret}`;
      if (made)
        return after?.["restoredFrom"] === undefined
          ? `${by} added ${secret} to ${at}`
          : `${by} put ${secret} back in ${at}`;
      if (gone) return `${by} removed ${secret} from ${at}`;
      return before["version"] !== after["version"] ||
        before["updatedAt"] !== after["updatedAt"]
        ? `${by} gave ${secret} in ${at} a new value`
        : `${by} changed who gets ${secret} in ${at}`;
    }
    case "secret-use": {
      const st = after ?? before;
      const secret = `the ${secretFor(st)} ${String(st?.["name"])} in ${at}`;
      if (stood) return `${they} could have ${secret}`;
      return made
        ? `${by} let ${whom} have ${secret}`
        : `${by} stopped ${whom} having ${secret}`;
    }
    case "variable": {
      const of = (st: Audit.State | null) => String(st?.["name"]);
      const where = `of ${String((after ?? before)?.["environment"])} in ${at}`;
      if (made) return `${by} added the variable ${of(after)} ${where}`;
      if (gone) return `${by} removed the variable ${of(before)} ${where}`;
      return of(before) === of(after)
        ? `${by} changed the variable ${of(after)} ${where}`
        : `${by} changed the variable ${of(before)} ${where}, now ${of(after)}`;
    }
    case "mods": {
      const file = (after ?? before)?.["name"];
      // An entry from when a repository's mods were one file names none.
      const mod = typeof file === "string" ? `the mod ${file}` : "the mods";
      if (stood) return `${r.on} had ${mod}`;
      return made
        ? `${by} added ${mod} to ${r.on}`
        : gone
          ? `${by} removed ${mod} from ${r.on}`
          : `${by} changed ${mod} in ${r.on}`;
    }
    case "bypass":
      return `${by} went past a branch rule on ${r.on}`;
    case "issue": {
      const n = (after ?? before)?.["number"];
      const issue = typeof n === "number" ? `issue #${String(n)}` : "an issue";
      return after === null
        ? `${by} purged ${issue} from ${r.on}`
        : after["deleted"] === true
          ? `${by} deleted ${issue} in ${r.on}`
          : `${by} restored ${issue} in ${r.on}`;
    }
    case "project":
      return after === null
        ? `${by} deleted ${r.on} for good`
        : after["deleted"] === true
          ? `${by} deleted ${r.on}`
          : `${by} restored ${r.on}`;
    case "run": {
      const n = before?.["number"];
      return `${by} deleted workflow run${typeof n === "number" ? ` #${String(n)}` : ""} from ${r.on}`;
    }
    case "token": {
      const did = made ? "made" : gone ? "revoked" : "changed";
      // By the name it had then, as its page calls it. An entry from before names were kept has only its id.
      const name = (before ?? after)?.["name"];
      const own = r.by !== null && r.by === r.who;
      if (typeof name === "string")
        return `${by} ${did} ${own ? "the" : whose} token “${name}”`;
      return own
        ? `${by} ${did} a personal token`
        : `${by} ${did} a token for ${who}`;
    }
    case "sign-in-method": {
      const st = after ?? before;
      const provider = String(st?.["provider"]);
      const with_ = `with ${PROVIDER[provider] ?? provider}${email === null ? "" : ` (${email})`}`;
      if (stood) return `${they} could sign in ${with_}`;
      return made
        ? `${by} added a way to sign in to ${whose} account, ${with_}`
        : `${by} removed a way to sign in to ${whose} account, ${with_}`;
    }
    case "sign-in":
      if (after?.["link"] === "used")
        return `${by} signed in on the web with a link a token made`;
      if (typeof before?.["session"] === "string")
        return `${by} signed out one of ${whose} browsers`;
      if (typeof after?.["session"] === "string")
        return `${by} signed in on the web`;
      if (made) return `${by} made a link to sign in to ${whose} account`;
      // Said with how: "with an administrator's sign-in link" (WHY).
      if (linkUsed) return `${by} signed in to ${whose} account`;
      return r.by !== null && r.by === r.who
        ? `${by} used a link to sign in to ${whose} account`
        : `${by} ended a link to sign in to ${whose} account`;
    case "restore":
      return `${by} asked to put ${me(r.on) ? "your account" : r.on} back as it was`;
    case "site-admin":
      return made
        ? `${by} made ${who} a site administrator`
        : `${by} ended ${whose} time as a site administrator`;
    case "app": {
      const app = `the app at ${siteOf((after ?? before)?.["client"])}`;
      return made
        ? `${by} connected ${app} to ${whose} account`
        : `${by} disconnected ${app} from ${whose} account`;
    }
    case "model":
      return `${by} chose what ${r.on} runs on next`;
    case "machine":
      return `${by} ${MACHINE[String(after?.["op"])] ?? "was in"} ${r.on}'s machine`;
    case "export":
      return `${by} took a backup with a backup token`;
    case "key":
      if (made) return `${by} saved ${r.on}`;
      if (gone) return `${by} removed ${r.on}`;
      // Only a new value has a new time it was saved. Whoever cleans up after a leak looks for that one.
      return before["savedAt"] !== after["savedAt"]
        ? `${by} replaced ${r.on}`
        : `${by} changed where ${r.on} may go`;
    case "key-use":
      return made
        ? `${by} let ${who} use ${r.on}`
        : gone
          ? `${by} stopped ${who} using ${r.on}`
          : `${by} changed how ${who} may use ${r.on}`;
    case "funds":
      // An old one written down from its Ledger row, which didn't say who moved it (githost#732).
      if (r.by === null && after?.["recorded"] !== undefined)
        return `${r.on}'s budget was ${made ? "set" : "changed"}, and who did it wasn't kept`;
      return `${by} ${made ? "set" : "changed"} ${r.on}'s budget`;
    case "may-start":
      return before?.["mayStart"] === after?.["mayStart"]
        ? `${by} changed what ${r.on} may start agents on`
        : `${by} changed whether ${r.on} may start agents`;
    case "shut-out":
      return made
        ? `${by} shut ${who} out of ${r.on}`
        : !gone
          ? `${by} shut ${who} out of ${r.on}, whose own side had taken it off already`
          : `${by} let ${who} back into ${r.on}`;
    case "github-import": {
      const from = after?.["from"];
      return `${by} copied issues to ${r.on} from ${typeof from === "string" ? from + " on GitHub" : "GitHub"}`;
    }
    case "webhook":
      return made
        ? `${by} added a webhook for ${hostOf(after)} to ${r.on}`
        : gone
          ? `${by} removed the webhook for ${hostOf(before)} from ${r.on}`
          : hookMoved(before, after)
            ? `${by} changed the webhook for ${hostOf(after)} on ${r.on}`
            : `${by} changed the address or secret of the webhook for ${hostOf(after)} on ${r.on}`;
    case "visibility":
      return `${by} changed who can see ${r.on}`;
    case "owner":
      return `${by} moved ${r.on} to another owner`;
    case "push-protection-bypass":
      return `${by} pushed a token past push protection to ${r.on}`;
    case "grant":
      return made
        ? `${by} set what ${r.on} may do`
        : gone
          ? `${by} took ${r.on}'s grant away`
          : `${by} changed what ${r.on} may do`;
    case "stop":
      return gone
        ? `${by} lifted ${r.on}'s suspension`
        : `${by} suspended ${r.on}`;
    case "creator": {
      const to = after?.["creator"];
      if (r.why === null && to === byId) return `${by} took over ${r.on}`;
      return typeof to === "number"
        ? `${by} moved ${r.on} under ${named(to)}`
        : `${by} changed who ${r.on} works for`;
    }
    case "goal":
      return made
        ? `${by} gave ${r.on} a goal`
        : `${by} changed ${r.on}'s goal`;
    case "agent": {
      const end = ENDINGS.find(
        (e) => !made && !gone && before[e.field] !== after[e.field],
      );
      if (end !== undefined)
        return typeof after?.[end.field] === "number"
          ? `${by} ${end.ended} ${r.on}`
          : `${by} restored ${r.on}`;
      return made
        ? `${by} made ${r.on}`
        : gone
          ? `${by} retired ${r.on}`
          : `${by} changed ${r.on}`;
    }
    case "account": {
      // Made (by itself, as it signed up, or by whoever made it), removed, an organization deleted or
      // brought back, or suspended, retired or restored.
      // A deleted account's name is free again, so the log names it by its id ("account 8"), which
      // is already an account's: "Account 8 was removed", not "account 8's account".
      const its = me(r.on)
        ? "your account"
        : r.on.startsWith("account ")
          ? r.on
          : `${r.on}'s account`;
      const deleted = after?.["deleted"];
      if (
        !made &&
        typeof deleted === "boolean" &&
        before["deleted"] !== deleted
      )
        return deleted
          ? `${by} deleted ${r.on.replace(SINCE_DELETED, "")}`
          : `${by} restored ${r.on}`;
      const end = ENDINGS.find(
        (e) => !made && !gone && before[e.field] !== after[e.field],
      );
      if (end !== undefined)
        return typeof after?.[end.field] === "number"
          ? `${by} ${end.ended === "revoked" ? "suspended" : end.ended} ${its}`
          : `${by} restored ${its}`;
      if (made)
        return r.by === r.on
          ? `${me(r.on) ? "You" : r.on} signed up`
          : `${by} made ${its}`;
      return gone
        ? `${its[0]?.toUpperCase()}${its.slice(1).replace(SINCE_DELETED, "")} was removed`
        : `${by} changed ${its}`;
    }
    case "team-member":
      return made
        ? `${by} added ${who} to ${r.on}`
        : gone
          ? `${by} removed ${who} from ${r.on}`
          : `${by} changed ${whose} place in ${r.on}`;
    default: {
      const thing = `${r.whatWords}${r.who !== null ? ` for ${r.who}` : ""} on ${r.on}`;
      return made
        ? `${by} gave ${thing}`
        : gone
          ? `${by} took away ${thing}`
          : `${by} changed ${thing}`;
    }
  }
}

/** Where a webhook sends, by its host: its path may be its receiver's secret, so the entry never had it. */
const hostOf = (hook: Audit.State | null): string =>
  typeof hook?.["host"] === "string" ? hook["host"] : "an address";

/**
 * Whether anything the entry can show moved. Where only its count of edits did, it was what the entry leaves out: the
 * address past its host, or the secret.
 */
const hookMoved = (
  before: Audit.State | null,
  after: Audit.State | null,
): boolean =>
  ["host", "events", "active", "insecureSsl", "hasSecret"].some(
    (k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]),
  );

/** A computer's name as a rename says it: one its person made up can be any words, so both are quoted. */
function quotedName(state: Audit.State | null): string {
  const name = state?.["name"];
  return typeof name === "string" && name !== "" ? `“${name}”` : "another name";
}

/**
 * A computer or a codespace by the name it had then. An entry from before names were kept has only its id: its first
 * eight characters tell two apart.
 */
function computerNamed(state: Audit.State | null, on: string): string {
  const name = state?.["name"];
  if (state?.["kind"] === "container") return "a machine at githost";
  const kind = state?.["kind"] === "codespace" ? "codespace" : "computer";
  return typeof name === "string" && name !== ""
    ? `the ${kind} ${name}`
    : `a ${kind} (${on.replace(/^computer /, "").slice(0, 8)})`;
}

/** The settings page for each kind an account's own entry can be. */
const ACCOUNT_PLACE: Readonly<
  Record<
    string,
    {
      readonly tab: "sign-in" | "tokens" | "connections";
      readonly label: string;
    }
  >
> = {
  "sign-in-method": { tab: "sign-in", label: "Sign-in methods" },
  "sign-in": { tab: "sign-in", label: "Sign-in methods" },
  token: { tab: "tokens", label: "Tokens" },
  app: { tab: "connections", label: "Connections" },
};

/** Where what an entry left standing can be changed: a person's own settings, an agent's page, a repository's settings. */
function placeOf(
  org: string,
  l: Audit.Listed,
  named: (id: number | string) => string,
): AuditRow["place"] {
  const { on, what, after } = l.entry;
  if (after === null || what === "goal" || what === "machine") return null;
  if (on.kind === "agent" && l.names.some((n) => n.id === Number(on.id)))
    return { href: agentPath(named(on.id)), label: "Agent" };
  if (
    on.kind === "repository" &&
    l.repository !== null &&
    what !== "run" &&
    what !== "issue"
  ) {
    if (what === "workflow")
      return {
        href: actionsPath(`${org}/${l.repository}`, {
          workflow: workflowFile(after),
        }),
        label: "Workflow",
      };
    return {
      href: `${repoPath(`${org}/${l.repository}`)}/settings${what === "webhook" ? "/hooks" : ""}`,
      label: what === "webhook" ? "Webhooks" : "Settings",
    };
  }
  if (on.kind === "organization" && what === "webhook")
    return {
      href: `/orgs/${encodeURIComponent(org)}/settings/hooks`,
      label: "Webhooks",
    };
  const place = ACCOUNT_PLACE[what];
  // An account's own: its settings are the reader's only when it's theirs, and an agent's are on its page.
  return on.kind === "account" && place !== undefined && named(on.id) === org
    ? { href: settingsPath(place.tab), label: place.label }
    : null;
}

/** A sentence that starts with "you", "your", "account 8" or "the computer" starts with a capital; a login keeps its own. */
const capitalized = (t: string): string =>
  /^(?:you|your|account \d+|(?:the|a) (?:computer|codespace))\b/.test(t)
    ? t.charAt(0).toUpperCase() + t.slice(1)
    : t;

/** A Project by its title, quoted since a title has spaces; by its number only when it's gone. */
function projectNamed(l: Audit.Listed, id: number | string): string {
  const title = l.projects.find((n) => n.id === Number(id))?.name;
  return title === undefined
    ? `project ${String(id)}`
    : `the Project “${title}”`;
}

/**
 * A key by its name, and the repository it's saved in: two repositories may each have an NPM_TOKEN. Only a
 * repository's own key (`r7.4`) is in one: an account's may be given to a repository, which the sentence names as who
 * uses it, as it names whose workflows do. By its id only when no name was kept.
 */
function keyNamed(org: string, l: Audit.Listed, id: number | string): string {
  const { who } = l.entry;
  const where =
    l.repository === null ||
    !String(id).startsWith("r") ||
    who?.kind === "workflows" ||
    who?.kind === "mirror"
      ? ""
      : ` in ${org}/${l.repository}`;
  return l.key === null
    ? `a key${where} (${String(id)})`
    : `key ${l.key}${where}`;
}

/**
 * One entry in words. `accepted`: its act is someone taking up an invitation, which ends the
 * invitation and gives the role or the membership at once (acceptedActs).
 */
export function rowOf(
  org: string,
  l: Audit.Listed,
  accepted = false,
  viewer: string | null = null,
): AuditRow {
  const { entry: e } = l;
  const named = (id: number | string): string =>
    l.names.find((n) => n.id === Number(id))?.name ??
    `account ${String(id)}${l.deleted.includes(Number(id)) ? SINCE_DELETED : ""}`;
  const team = (id: number | string): string =>
    `team ${l.teams.find((n) => n.id === Number(id))?.name ?? String(id)}`;
  const why = e.from?.why ?? null;
  const row = {
    seq: l.seq,
    at: e.at,
    by: e.by === null ? null : named(e.by.id),
    admin: e.admin,
    reason: l.reason,
    what: e.what,
    whatWords: whatWords(e.what),
    why,
    whyWords:
      why === null
        ? null
        : why === "already-there" && e.what === "secret"
          ? "already there when recording began, so its value is at least that old"
          : whyWords(why),
    through:
      e.by?.kind !== "user" || e.through === null
        ? null
        : e.through.kind === "token"
          ? e.what === "token"
            ? "with another token"
            : "with a token"
          : e.through.kind === "connector"
            ? "through a connected app"
            : null,
    place: placeOf(org, l, named),
    on:
      e.on.kind === "repository"
        ? l.repository === null
          ? `repository ${String(e.on.id)}`
          : `${org}/${l.repository}`
        : e.on.kind === "organization"
          ? org
          : e.on.kind === "account" || e.on.kind === "agent"
            ? named(e.on.id)
            : e.on.kind === "team"
              ? team(e.on.id)
              : e.on.kind === "project"
                ? projectNamed(l, e.on.id)
                : e.on.kind === "key"
                  ? keyNamed(org, l, e.on.id)
                  : `${e.on.kind} ${String(e.on.id)}`,
    who:
      e.who === null
        ? null
        : e.who.kind === "account"
          ? named(e.who.id)
          : e.who.kind === "team"
            ? team(e.who.id)
            : e.who.kind === "everyone"
              ? `everyone in ${org}`
              : e.who.kind === "repository" && l.repository !== null
                ? `${org}/${l.repository}`
                : e.who.kind === "workflows" || e.who.kind === "mirror"
                  ? `${l.repository === null ? "the repository" : `${org}/${l.repository}`}'s ${e.who.kind}`
                  : `${e.who.kind} ${String(e.who.id)}`,
  };
  return {
    ...row,
    sentence: capitalized(
      sentenceOf(
        row,
        e.before,
        e.after,
        accepted,
        named,
        e.by === null ? null : Number(e.by.id),
        viewer,
        l.signIn,
      ),
    ),
    // Its sentence says all of it.
    changes:
      e.what === "codespace" ? [] : changesOf(e.what, e.before, e.after, named),
  };
}

/**
 * The acts among `entries` in which someone took up an invitation: the invitation ended, and the same
 * person did it and got a role or a membership, all in one act. An acceptance cut in two by the
 * page's edge isn't seen, and its half reads plainly.
 */
export function acceptedActs(entries: readonly Audit.Listed[]): Set<string> {
  const self = (e: Audit.Entry): boolean =>
    e.by !== null &&
    e.who?.kind === "account" &&
    Number(e.who.id) === Number(e.by.id);
  const ended = new Set(
    entries
      .filter(
        ({ entry: e }) =>
          e.what === "invitation" && e.after === null && self(e),
      )
      .map((l) => l.entry.act),
  );
  return new Set(
    entries
      .filter(
        ({ entry: e }) =>
          (e.what === "role" || e.what === "member") &&
          e.before === null &&
          self(e) &&
          ended.has(e.act),
      )
      .map((l) => l.entry.act),
  );
}

/** A page of `tenantId`'s log before `before` (a seq), filtered; `next` the seq to read on before. */
export async function auditOf(
  s: Services,
  org: string,
  tenantId: number,
  q: {
    before: number | null;
    /** An account's id. */
    by: number | null;
    what: string | null;
    why: string | null;
    /** A saved key's id. */
    key: string | null;
    secret: SecretPlace.Place | undefined;
  },
  /** Who reads it, by login: they're "you" in its sentences. */
  viewer: string | null,
): Promise<{ items: AuditRow[]; next: string | null }> {
  const page = await s.withSeal(async (on) => {
    s.budget.spend("tenant audit log");
    return Tenant.auditLog(
      { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
      { tenantId },
      {
        before: q.before,
        limit: AUDIT_PAGE,
        by: q.by,
        what: q.what,
        why: q.why,
        key: q.key,
        secret: q.secret,
      },
    );
  });
  const accepted = acceptedActs(page.entries);
  return {
    items: page.entries.map((l) =>
      rowOf(org, l, accepted.has(l.entry.act), viewer),
    ),
    next: page.next === null ? null : String(page.next),
  };
}

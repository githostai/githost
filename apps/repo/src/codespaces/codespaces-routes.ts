// The codespaces aspect's routes, within the keys object of a level (codespaces.ts). Who may is decided
// before a call arrives: Repo for a repository's object (`r<id>`), on its own `codespaces` claim; auth for an
// account's (`a<id>`), on a `codespaces` claim for that account, which api carries. KeysDomain refuses a
// claim from the other one, and auth's for another account. A start's read takes api's `codespaces-start`,
// which api makes only from auth's answer about the agent the engine named.
import { principal, service, type Route } from "@githost/lib/route-table";

const MANAGE = [
  service(["repo"], "codespaces"),
  service(["auth"], "codespaces"),
  // auth's, for a person's own account: every secret there is "selected", as on GitHub.
  service(["auth"], "codespaces-user"),
];
const NAME = ":name";

const CODESPACES_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/public-key",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "GitHub's public-key: this level's libsodium key, made on first use. Codespaces.PublicKey.",
    // Rows: 1 R / 0 W at a few secrets and at MAX_SECRETS (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "A page of this level's secrets (?limit&offset), never a value: Codespaces.Secrets.",
    // Rows: 10 R / 0 W beside a few, 302 R / 0 W for a page of 100 beside MAX_SECRETS (the page, the count of all,
    // and up to two of each one's selected agents, for none, one or several) (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 380, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/reaching",
    accepts: [service(["repo"], "organization-secrets")],
    subrequests: 0,
    summary:
      "Which of this organization's secrets (its Codespaces ones, or in `o<id>` its Actions ones) reach ?repoId (?private), by a start's own rule: a page (?limit&offset) of names and dates, and nothing else of them: Codespaces.Reaching.",
    // As a start's read: every secret, and one probe each of its selected repositories (codespaces-rows.test.ts).
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/start",
    accepts: [
      service(["api"], "codespaces-start"),
      // An organization's Actions secrets (`o<id>`), for a job in StartQuery's repository: boxes under DATA_KEYS.
      service(["repo"], "actions-job"),
    ],
    subrequests: 0,
    summary:
      "What applies to a start in Codespaces.StartQuery's repository: Codespaces.StartAnswer, boxes sealed to the engine, none for a secret with a place.",
    // Rows: 7 R / 0 W beside a few, 102 R / 0 W beside MAX_SECRETS (every secret, one probe each of its selections) (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 0,
    summary: "One secret, never its value: Codespaces.SecretVal.",
    // Rows: 1 R / 0 W at either size (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 1 /* Anthropic, asked whether it takes a Claude API key */,
    summary:
      "Codespaces.PutBody: its value sealed to the engine and kept, with visibility, selection and place; 422 `key-refused` for a Claude API key Anthropic refuses. Codespaces.PutAnswer.",
    // Rows: 21 R / 11 W for 4 selected, 41,026 R / 33,015 W for MAX_SELECTED repositories and MAX_SELECTED_AGENTS agents in place of as many: the old selections go and each new one is written with its index, and each is an audit entry with its copy for the owner (codespaces-rows.test.ts), and a quarter more.
    rows: {
      read: 2_600,
      written: 2_600,
      each: {
        read: 26,
        written: 21,
        most: 2_000 /* MAX_SELECTED + MAX_SELECTED_AGENTS */,
      },
    },
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME,
    accepts: MANAGE,
    subrequests: 0,
    summary: "Forget it, with its selection. 204; 404 when there's none.",
    // Rows: 6 R / 6 W beside a few, 2,002 R / 2,002 W for one selected for MAX_SELECTED repositories and MAX_SELECTED_AGENTS agents, which go with it (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 2_600, written: 2_600 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME + "/repositories",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "An account-level secret's selected repositories (?limit&offset): Codespaces.Selected.",
    // Rows: 5 R / 0 W beside a few, 2,001 R / 0 W for the last page of MAX_SELECTED (an offset reads the rows it skips, and the total counts them all) (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 2_600, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/repositories",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Exactly these repositories, {repoIds}. 204.",
    // Rows: 3 R / 6 W for 2 in place of 2, 19,009 R / 17,004 W for MAX_SELECTED in place of as many: the old go, at most MAX_SELECTED, each new one is written with its index, and each is an audit entry with its copy for the owner (codespaces-rows.test.ts), and a quarter more.
    rows: {
      read: 1_300,
      written: 1_300,
      each: { read: 24, written: 22, most: 1_000 /* MAX_SELECTED */ },
    },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/repositories/:repoId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Add one repository. 204.",
    // Rows: 15 R / 12 W beside a few, 1,013 R / 12 W beside MAX_SELECTED (counted against the cap), with its audit entry and the copy for the owner (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 1_300, written: 15 },
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME + "/repositories/:repoId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary: "Remove one repository. 204.",
    // Rows: 16 R / 11 W at either size, with its audit entry and the copy for the owner (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 20, written: 14 },
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/chosen",
    accepts: [service(["api"], "codespaces-start")],
    subrequests: 0,
    summary:
      "A person's secrets for the agent of Codespaces.ChosenQuery that its repository doesn't give it: Codespaces.ChosenAnswer, each with at most 20 of the repositories it's chosen for, which api then asks (githost#755).",
    rows: { read: 2600, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/use",
    accepts: [service(["api"], "codespaces-start")],
    subrequests: 0,
    summary:
      "The key door's ask for one use of a held-back secret by one start, Codespaces.UseQuery: Codespaces.UseAnswer, its box and place while it still applies to that start and is still held back. Rows: ≤ 3 R (the secret, and one probe each of the repository and agent selections), 0 W.",
    rows: { read: 3, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/agents/:agentId(\\d+)",
    accepts: MANAGE,
    subrequests: 0,
    summary:
      "The secrets at this level the agent uses, whatever their repositories: Codespaces.AgentSecrets (access.md §5's sentence; never more than it has, at making).",
    // Rows: 6 R / 0 W beside a few, 101 R / 0 W beside MAX_SECRETS (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/agents/:agentId(\\d+)/select",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own account only: give an agent being made each named secret, {names, makerId} (a secret for all their agents needs nothing). makerId is the agent making it, which gives only what it uses, or null for the person. In place of any it was given before. 204; 404 for a name that isn't there, or 403 where an agent gives it, giving none.",
    // Rows: 2,203 R / 853 W for 98 names where few have each, and 1,001 R for one name MAX_SELECTED_AGENTS have, all counted against the cap; 607 R / 403 W to take back 50 and give none, twice that for the most it can have been given (MAX_SECRETS). Each giving and each taking is an audit entry with its copy (codespaces-rows.test.ts), and a quarter more.
    rows: {
      read: 1_600,
      written: 1_050,
      each: { read: 1_300, written: 6, most: 100 /* MAX_SECRETS */ },
    },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME + "/agents",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own secret's selected agents (?limit&offset): Codespaces.SelectedAgents.",
    // Rows: 5 R / 0 W beside a few, 2,001 R / 0 W for the last page of MAX_SELECTED_AGENTS (an offset reads the rows it skips, and the total counts them all) (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 2_600, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/agents",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own secret: exactly these agents, {agentIds}, and the secret for those selected. 204.",
    // Rows: 14 R / 5 W for 2 in place of 2, 22,011 R / 16,005 W for MAX_SELECTED_AGENTS in place of as many: the old go, each checked against the list, and each change is an audit entry with its copy (codespaces-rows.test.ts), and a quarter more.
    rows: {
      read: 1_300,
      written: 1_300,
      each: { read: 27, written: 20, most: 1_000 /* MAX_SELECTED_AGENTS */ },
    },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME + "/agents/:agentId(\\d+)",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary: "A person's own secret: add one agent. 204.",
    // Rows: 17 R / 11 W beside a few, 1,015 R / 11 W beside MAX_SELECTED_AGENTS (counted against the cap), with its audit entry and the copy (codespaces-rows.test.ts), and a quarter more.
    rows: { read: 1_300, written: 14 },
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME + "/agents/:agentId(\\d+)",
    accepts: [service(["auth"], "codespaces-user")],
    subrequests: 0,
    summary:
      "A person's own secret: take it from one agent, and from each it gave it to as it made them. 204.",
    // Rows: 24 R / 11 W for one that gave it to none, 38 R / 20 W for one that gave it to 2, 12,014 R / 8,004 W for one that gave it to the rest of MAX_SELECTED_AGENTS: each it's taken from is an audit entry with its copy (codespaces-rows.test.ts), and a quarter more.
    rows: {
      read: 30,
      written: 14,
      each: { read: 15, written: 10, most: 1_000 /* MAX_SELECTED_AGENTS */ },
    },
  },
];

/** Repo's front for a repository's secrets (codespaces-repo-http.ts): can() (1), and the keys object (1). */
const REPO_CODESPACES_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/may-write",
    accepts: [
      service(["api"], "codespaces-start"),
      service(["auth"], "codespaces-claude"),
    ],
    subrequests: 1,
    summary:
      "As an agent's container starts, or a person's own codespace: may the claim's account write here as it stands ({ownerId, chain}, ownerId null for a person: can(contents:write) for it, its chain capping its role, 1)? {may: true, private} (private or internal, for its organization's secrets kept for those) or {may: false}. Only then does its start get this repository's Codespaces secrets, and its organization's, as GitHub gives them only to those with write access. And to auth, as it picks where an agent starts: whether an organization's Claude credential is for the repository it works in (works-in.ts).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/public-key",
    accepts: [principal],
    subrequests: 2,
    summary:
      "The repository's Codespaces public key (secrets:write): Codespaces.PublicKey.",
    // Rows: 1 R / 0 W beside one secret and beside MAX_SECRETS: can()'s, the keys object's own declared apart (codespaces-repo.test.ts), with room.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/organization-secrets",
    accepts: [principal],
    subrequests: 3,
    summary:
      "A page (?limit&offset) of its organization's Codespaces secrets that reach it (secrets:write), names and dates only: Codespaces.Reaching, none for a person's repository. can() (1), whose the repository is in the directory (1), the organization's keys object (1).",
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets",
    accepts: [principal],
    subrequests: 2,
    summary:
      "A page of the repository's Codespaces secrets (secrets:write; ?limit&offset), never a value.",
    // Rows: 1 R / 0 W beside one secret and beside MAX_SECRETS: can()'s, the keys object's own declared apart (codespaces-repo.test.ts), with room.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "GET",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary: "One secret (secrets:write), never its value.",
    // Rows: 1 R / 0 W beside one secret and beside MAX_SECRETS: can()'s, the keys object's own declared apart (codespaces-repo.test.ts), with room.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "PUT",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary:
      "Set one (codespaces-secrets:admin, a person): {encrypted_value, key_id} or {value}, and githost's `where`. Without the value, `where` may only narrow or hold back: 422 `value-needed`. Codespaces.PutAnswer; 201 when new.",
    // Rows: 1 R / 0 W beside one secret and beside MAX_SECRETS: can()'s, the keys object's own declared apart (codespaces-repo.test.ts), with room.
    rows: { read: 5, written: 5 },
  },
  {
    aspect: "codespaces",
    method: "DELETE",
    path: "/codespaces/secrets/" + NAME,
    accepts: [principal],
    subrequests: 2,
    summary: "Forget one (codespaces-secrets:admin, a person). 204.",
    // Rows: 1 R / 0 W beside one secret and beside MAX_SECRETS: can()'s, the keys object's own declared apart (codespaces-repo.test.ts), with room.
    rows: { read: 5, written: 5 },
  },
];

export { CODESPACES_ROUTES, REPO_CODESPACES_ROUTES };

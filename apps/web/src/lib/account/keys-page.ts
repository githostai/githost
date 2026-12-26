// What Settings › Keys does, for a person's keys and an organization's alike: the list, the form that saves one, the
// page that answers an agent's ask for one, and one key's own page, each change opening in place (?edit=, ?give=1, ?confirm=). The route files find whose keys these
// are and lay out the page; this owns the reads, the POST and what it comes to. A refused save shows the form again
// as it was typed, but for the key, which is never sent back.
//
// Calls, past the route's own, with each function's in keys.ts: the list 8, its asks among them, and a person's own 2 more (myOrgs); an ask 3, and 1 to answer it; the form 2, a save 1 (and 2 for the form
// again, 1 when the name is taken); a key 3, with the form that gives it 2 more and 7 for who can have an agent use it,
// or with the record 3 more; a change 2, then a redirect, or the page again.
import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { formText } from "../form";
import {
  ended,
  passableFrom,
  losesBelow,
  lostQuery,
  lostText,
  passersOf,
  passOnText,
  usesOf,
  type AccountKey,
  type AccountKeyRow,
  type KeysElsewhere,
} from "../keys-held";
import type { AlsoSaved } from "./also-saved";
import { alsoSaved } from "./also-saved-read";
import {
  keyNamed,
  removedKey,
  removedPath,
  stillListed,
} from "../keys-removed";
import {
  accountRefusal,
  EMPTY_KEY,
  firstProblem,
  IN,
  limitsIn,
  limitsQuery,
  limitsText,
  nameProblem,
  PASTE_AGAIN,
  readKey,
  readTyped,
  readUntil,
  readWhere,
  samePlace,
  typedOf,
  type KeyLimits,
  type KeyProblems,
  type KeyTyped,
} from "../keys-form";
import { longDate } from "../format";
import { askPage, type AskView } from "../keys-ask-page";
import type { KeyAsk } from "../keys-asked";
import type { KeyUses } from "../repo/keys";
import {
  accountAsked,
  accountAsks,
  accountKey,
  accountKeyNumbered,
  accountKeys,
  accountKeyUses,
  agentNamed,
  answerAccountAsk,
  changeAccountKey,
  claudeKept,
  declineAccountAsk,
  giveToAgent,
  giveToRepository,
  keyChoices,
  keysPath,
  removeAccountKey,
  repositoryChoices,
  saveAccountKey,
  takeFromAgent,
  takeFromEveryone,
  takeFromRepository,
  type KeyAgent,
  type KeyChoices,
  type KeysPlace,
} from "./keys";
import { myOrgs } from "./orgs";
import { ownedBy } from "../people-box/login-text";
import { whoSteers, type Steerer } from "./who-steers";

export type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "new" }
  | { readonly kind: "key"; readonly number: number }
  | { readonly kind: "ask"; readonly id: number };

/** Which page `path` is, under Keys; undefined for none. */
export function modeOf(path: string | undefined): Mode | undefined {
  if (path === undefined || path === "") return { kind: "list" };
  if (path === "new") return { kind: "new" };
  const ask = /^asks\/([1-9]\d{0,8})$/.exec(path)?.[1];
  if (ask !== undefined) return { kind: "ask", id: Number(ask) };
  return /^[1-9]\d{0,8}$/.test(path)
    ? { kind: "key", number: Number(path) }
    : undefined;
}

export interface ListView {
  readonly mode: "list";
  readonly asks: readonly KeyAsk[];
  readonly keys: readonly AccountKeyRow[];
  readonly elsewhere: KeysElsewhere;
  readonly canSave: boolean;
  readonly claude: Awaited<ReturnType<typeof claudeKept>>;
  /** The organizations whose keys the viewer keeps too, by login: on their own list alone. */
  readonly owns: readonly string[];
  /** Where else the name of a key just removed is saved. */
  readonly also: AlsoSaved | "unread" | undefined;
  /** The key just removed, where githost's own redirect says which it was. */
  readonly gone:
    | { readonly scope: string; readonly number: number }
    | undefined;
  readonly did:
    | {
        readonly what: "removed" | "gone" | "ask-gone";
        readonly key: string | undefined;
      }
    | undefined;
}

export interface NewView {
  readonly mode: "new";
  readonly typed: KeyTyped;
  readonly problems: KeyProblems;
  readonly taken: number | undefined;
  readonly choices: KeyChoices;
  readonly agents: readonly number[];
  /** The agent named in the field that finds one, where there are more than are listed. */
  readonly to: string;
  readonly repositories: readonly number[];
  readonly until: string;
  readonly passOn: boolean;
}

type Asking =
  | "remove"
  | "everyone"
  | { readonly agent: number }
  | { readonly repository: number }
  | undefined;

export interface KeyView {
  readonly mode: "key";
  readonly key: AccountKey;
  readonly uses: KeyUses | null;
  readonly open: "where" | "key" | "about" | "give" | undefined;
  /** Where else its name is saved, once it's asked whether to remove it. */
  readonly also: AlsoSaved | "unread" | undefined;
  readonly asking: Asking;
  readonly typed: KeyTyped;
  readonly about: string;
  readonly problems: KeyProblems;
  readonly stale: boolean;
  readonly did: Did | undefined;
  /** What was chosen as it was saved for nobody, for the form that gives it. */
  readonly limits: KeyLimits;
  /** Who can have one of those that have it use it, once that's asked. */
  readonly steers:
    | { readonly agentId: number; readonly by: readonly Steerer[] | null }
    | undefined;
  /** The form that gives it, when that's open. */
  readonly give:
    | {
        /** The agents who have it already, by login. */
        readonly having: readonly string[];
        readonly repositories: readonly string[];
        readonly to: string;
        readonly until: string;
        readonly passOn: boolean;
        readonly passers: ReturnType<typeof passersOf>;
        readonly steers:
          | { readonly agent: string; readonly by: readonly Steerer[] | null }
          | { readonly repository: string }
          | undefined;
      }
    | undefined;
}

export interface AnswerView extends AskView {
  readonly mode: "ask";
}

export type KeysView = ListView | NewView | KeyView | AnswerView;

/** What the page answers, or throws where nobody can say what happened. */
function refused(e: unknown): HttpError {
  if (
    !(e instanceof HttpError) ||
    (e.status >= 500 && e.type !== "unavailable")
  )
    throw e;
  return e;
}

const idsIn = (form: FormData, field: string): number[] =>
  form
    .getAll(field)
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0);

export async function keysPage(
  Astro: AstroGlobal,
  p: KeysPlace,
  mode: Mode,
): Promise<KeysView | Response> {
  switch (mode.kind) {
    case "list":
      return listView(Astro, p);
    case "new":
      return newView(Astro, p);
    case "key":
      return keyView(Astro, p, mode.number);
    case "ask":
      return answerView(Astro, p, mode.id);
  }
}

async function listView(Astro: AstroGlobal, p: KeysPlace): Promise<ListView> {
  const { services, me } = Astro.locals;
  const gone = removedKey(Astro.url);
  const goneId =
    gone?.number === undefined
      ? undefined
      : { scope: `a${String(p.id)}`, number: gone.number };
  const [{ keys, canSave, elsewhere }, asks, claude, orgs, also] =
    await Promise.all([
      accountKeys(services, p),
      accountAsks(services, p),
      claudeKept(services, p, me?.admin === true),
      p.kind === "user" ? myOrgs(services) : [],
      gone === undefined
        ? undefined
        : alsoSaved(services, p, gone.name, goneId),
    ]);
  const q = Astro.url.searchParams;
  const what = q.get("did");
  return {
    mode: "list",
    asks,
    keys,
    elsewhere,
    canSave,
    claude,
    owns: orgs.filter((o) => o.role === "owner").map((o) => o.org),
    also,
    gone: goneId,
    did:
      what === "ask-gone" ||
      ((what === "removed" || what === "gone") && !stillListed(Astro.url, keys))
        ? { what, key: keyNamed(Astro.url) }
        : undefined,
  };
}

async function answerView(
  Astro: AstroGlobal,
  p: KeysPlace,
  id: number,
): Promise<AnswerView | Response> {
  const { services } = Astro.locals;
  const view = await askPage(
    Astro,
    {
      list: keysPath(p),
      read: (n) => accountAsked(services, p, n),
      answer: (n, body) => answerAccountAsk(services, p, n, body),
      decline: (n, because) => declineAccountAsk(services, p, n, because),
      refusal: (e, at) =>
        accountRefusal(e, {
          owner: p.login,
          yours: p.kind === "user",
          ...at,
          login: () => undefined,
        }),
    },
    id,
  );
  return view instanceof Response ? view : { mode: "ask", ...view };
}

/** What a link fills in: the key's name, beside the agents it chooses. Where the key goes is its person's to type. */
const askedFor = (q: URLSearchParams): KeyTyped => ({
  ...EMPTY_KEY,
  name: q.get("name") ?? "",
});

async function newView(
  Astro: AstroGlobal,
  p: KeysPlace,
): Promise<NewView | Response> {
  const { services } = Astro.locals;
  const q = Astro.url.searchParams;
  const choices = keyChoices(services, p);
  if (Astro.request.method !== "POST") {
    const offered = await choices;
    const linked = q.getAll("agent");
    // With more agents than are listed, a field finds any of them, and the first a link names is in it.
    const to = offered.moreAgents ? (linked[0] ?? "") : "";
    const named = new Set(
      linked.filter((l) => l !== to).map((l) => l.toLowerCase()),
    );
    return {
      mode: "new",
      typed: askedFor(q),
      problems: {},
      taken: undefined,
      choices: offered,
      agents: offered.agents
        .filter((a) => named.has(a.name.toLowerCase()))
        .map((a) => a.id),
      to,
      repositories: [],
      until: "",
      passOn: true,
    };
  }
  const form = await Astro.request.formData();
  const typed = readTyped(form);
  const agents = idsIn(form, "agent");
  const typedTo = formText(form, "to");
  const to = ownedBy(p.login, typedTo);
  const repositories = p.kind === "organization" ? idsIn(form, "repo") : [];
  const until = formText(form, "until");
  const passOn = form.has("pass");
  const key = readKey(form);
  const where = readWhere(typed);
  const ends = readUntil(until, Date.now());
  const badName = nameProblem(typed.name);
  let taken: number | undefined;
  let problems: KeyProblems = {
    ...("problems" in where ? where.problems : {}),
    ...(badName === undefined ? {} : { name: badName }),
    ...("problem" in key ? { key: key.problem } : {}),
    ...("problem" in ends ? { until: ends.problem } : {}),
  };
  if (
    "place" in where &&
    "key" in key &&
    "until" in ends &&
    firstProblem(problems) === undefined
  ) {
    // The list offers this account's own agents alone. One that's typed may be anybody's, so it's sent with whose it is.
    const given: KeyAgent[] = agents.map((id) => ({ id, ownerId: p.id }));
    let typedId: number | undefined;
    try {
      if (to !== "") {
        const agent = await agentNamed(services, to);
        typedId = agent.id;
        if (!agents.includes(agent.id)) given.push(agent);
      }
      const saved = await saveAccountKey(services, p, {
        name: typed.name,
        about: typed.about,
        value: key.key,
        where: where.place,
        agents: given,
        repoIds: repositories,
        until: ends.until,
        mayPassOn: passOn,
      });
      // Saved for no agent, so nothing holds what was chosen for one: it goes along to the form that gives it.
      const limits =
        given.length > 0
          ? {}
          : limitsQuery({
              until: repositories.length > 0 ? "" : until,
              passOn,
            });
      return Astro.redirect(
        `${keysPath(p)}/${String(saved)}?${new URLSearchParams({ did: "saved", ...limits }).toString()}`,
        303,
      );
    } catch (e) {
      const names = new Map((await choices).agents.map((a) => [a.id, a.name]));
      problems = accountRefusal(refused(e), {
        owner: p.login,
        yours: p.kind === "user",
        key: typed.name.toUpperCase(),
        login: (id) => (id === typedId ? to : names.get(id)),
      });
      if (problems.name !== undefined)
        taken = await accountKeyNumbered(services, p, typed.name);
    }
  }
  problems.key ??= PASTE_AGAIN;
  Astro.response.status = 422;
  return {
    mode: "new",
    typed,
    problems,
    taken,
    choices: await choices,
    agents,
    // As typed, like every field here: written otherwise, it's taken for words the answer lost (kept-words.ts showsWords).
    to: typedTo,
    repositories,
    until,
    passOn,
  };
}

const EDITS = ["where", "key", "about", "give"] as const;
type Edit = (typeof EDITS)[number];
const editOf = (v: string | null): Edit | undefined =>
  EDITS.find((x) => x === v);

/** What just happened, and the one agent that could be told of it. */
export interface Did {
  readonly title: string;
  readonly text: string;
  readonly tell?: string | undefined;
}

/**
 * Whoever was just given a key. An agent at work has it within seconds and is told; any other has it when it next
 * starts, as every agent has one given to its repository, and nobody has told it.
 */
function gave(
  title: string,
  agents: readonly string[],
  repositories: readonly string[],
  /** Whether the one agent may pass it on, in words. */
  passing: string,
): Did {
  const [only] = agents;
  if (only !== undefined && agents.length === 1 && repositories.length === 0)
    return {
      title,
      text: `If ${only} is at work, it has the key within seconds and is told. Otherwise it has it when it next starts, and a message starts it. ${passing}`,
      tell: only,
    };
  const all = [
    ...(agents.length > 3 ? [`${String(agents.length)} agents`] : agents),
    ...repositories.map((r) => `agents working in ${r}`),
  ];
  return {
    title,
    text:
      agents.length === 0
        ? `Agents working in ${new Intl.ListFormat("en").format(repositories)} have the key when they next start. githost hasn't told them.`
        : `${new Intl.ListFormat("en").format(all)} can use it. An agent named here that's at work has it within seconds and is told, and any other has it when it next starts.`,
  };
}

/** What a finished change says, once: the redirect's `?did=`. */
function didOf(q: URLSearchParams, key: AccountKey): Did | undefined {
  const now = Date.now();
  const nameOf = (h: AccountKey["agents"][number]) =>
    h.login ?? "An agent that's gone";
  const placeOf = (r: AccountKey["repositories"][number]) =>
    r.name ?? "a repository you can't open";
  switch (q.get("did")) {
    case "saved": {
      const agents = key.agents.filter((h) => !ended(h, now)).map(nameOf);
      const repositories = key.repositories.map(placeOf);
      const limits = limitsIn(q, now);
      const ends = readUntil(limits.until, now);
      const chose = limitsText(
        limits,
        "until" in ends && ends.until !== null ? longDate(ends.until) : "",
      );
      return agents.length + repositories.length === 0
        ? {
            title: "Saved.",
            text: `Nobody has it until you give it to an agent.${chose === undefined ? "" : ` ${chose}`}`,
          }
        : gave(
            "Saved.",
            agents,
            repositories,
            passOnText(
              key.agents.some((h) => !ended(h, now) && h.mayPassOn),
              [],
            ),
          );
    }
    case "gave": {
      const agents = key.agents.filter(
        (h) => String(h.agentId) === q.get("agent"),
      );
      const repositories = key.repositories.filter(
        (r) => String(r.repoId) === q.get("repo"),
      );
      return agents.length + repositories.length === 0
        ? undefined
        : gave(
            "Done.",
            agents.map(nameOf),
            repositories.map(placeOf),
            `${passOnText(
              agents.some((h) => h.mayPassOn),
              agents.flatMap((h) =>
                passableFrom(
                  key.agents.flatMap((x) => x.passedTo),
                  h.agentId,
                  now,
                ),
              ),
            )}${lostText(q, usesOf(key.agents), now)}`,
          );
    }
    case "took-all":
      return {
        title: "Taken from everyone.",
        text: "The next use of it fails, wherever it is. If somebody may have the key itself, end it at the service too.",
      };
    case "took":
      return { title: "Taken away.", text: "The next use of it there fails." };
    case "moved":
      return { title: "Saved.", text: "This is where it may go now." };
    case "replaced":
      return {
        title: "Replaced.",
        text:
          key.repositories.length === 0 &&
          key.agents.every((h) => ended(h, now))
            ? "Nobody has it until you give it to an agent."
            : "The new key is used from now on. Whoever had it still does.",
      };
    case "about":
      return { title: "Saved.", text: "What it's for is changed." };
    default:
      return undefined;
  }
}

function askingOf(q: URLSearchParams): Asking {
  if (q.get("confirm") === "remove") return "remove";
  if (q.get("confirm") === "take-all") return "everyone";
  if (q.get("confirm") !== "take") return undefined;
  const agent = Number(q.get("agent"));
  if (agent > 0) return { agent };
  const repository = Number(q.get("repo"));
  return repository > 0 ? { repository } : undefined;
}

async function keyView(
  Astro: AstroGlobal,
  p: KeysPlace,
  number: number,
): Promise<KeyView | Response> {
  const { services } = Astro.locals;
  const list = keysPath(p);
  const posted =
    Astro.request.method === "POST"
      ? await Astro.request.formData()
      : undefined;
  let key = await accountKey(services, p, number);
  if (key === undefined) {
    const was = posted === undefined ? "" : formText(posted, "was");
    return Astro.redirect(
      `${list}?${new URLSearchParams({ did: "gone", ...(was === "" ? {} : { key: was }) }).toString()}`,
      303,
    );
  }
  const q = Astro.url.searchParams;
  let open = q.get("give") === "1" ? "give" : editOf(q.get("edit"));
  let typed = typedOf(key.where);
  let about = key.about;
  // Opened for one agent (?give=1&to=owner/name): its field starts filled in.
  let to = q.get("to") ?? "";
  if (!to.startsWith(IN)) to = ownedBy(p.login, to);
  /** What was typed for it, which a refusal shows again as it was. */
  let typedTo: string | undefined;
  let until = q.get("until") ?? "";
  // The form sent to see who could use it (?reach=1) says it as a box does: absent where it's unticked.
  // For one that had the key, it starts as that was: giving it again isn't taking back a no.
  let passOn =
    q.get("reach") === "1"
      ? q.has("pass")
      : (key.agents.find((h) => h.login !== undefined && h.login === to)
          ?.mayPassOn ?? limitsIn(q, Date.now()).passOn);
  let problems: KeyProblems = {};
  let stale = false;

  if (posted !== undefined) {
    const held = key;
    // At the top, where the page says what was done: at a heading further down, that would be off the screen (githost#902).
    const done = (did: string, more: Record<string, string> = {}) =>
      Astro.redirect(
        `${list}/${String(number)}?${new URLSearchParams({ did, ...more }).toString()}`,
        303,
      );
    const action = formText(posted, "action");
    if (action === "remove") {
      await removeAccountKey(services, p, number);
      return Astro.redirect(
        removedPath(list, { name: held.name, number, hosts: held.where.hosts }),
        303,
      );
    }
    if (action === "take-all") {
      await takeFromEveryone(services, p, number);
      return done("took-all");
    }
    if (action === "take") {
      const [agent] = idsIn(posted, "agent");
      const [repo] = idsIn(posted, "repo");
      if (agent !== undefined) await takeFromAgent(services, p, number, agent);
      else if (repo !== undefined)
        await takeFromRepository(services, p, number, repo);
      return done("took");
    }
    const edit = editOf(action);
    if (edit !== undefined) {
      open = edit;
      // The version the form was filled from: nothing made from an older one is saved, which could put back what
      // somebody else took out meanwhile.
      const version = Number(formText(posted, "version"));
      const pasted = formText(posted, "key").trim() !== "";
      const value = pasted || edit === "key" ? readKey(posted) : undefined;
      if (edit === "where") typed = readTyped(posted);
      if (edit === "about") about = formText(posted, "about").trim();
      typedTo = formText(posted, "to");
      to = typedTo.trim();
      if (!to.startsWith(IN)) to = ownedBy(p.login, to);
      until = formText(posted, "until");
      passOn = posted.has("pass");
      const where = edit === "where" ? readWhere(typed, held.where) : undefined;
      const ends = readUntil(until, Date.now());
      problems = {
        ...(where !== undefined && "problems" in where ? where.problems : {}),
        ...(value !== undefined && "problem" in value
          ? { key: value.problem }
          : {}),
        ...("problem" in ends ? { until: ends.problem } : {}),
        ...(edit === "give" && to === ""
          ? { agent: "Choose who gets it." }
          : {}),
      };
      if (firstProblem(problems) === undefined && "until" in ends) {
        const sent =
          value !== undefined && "key" in value ? { value: value.key } : {};
        try {
          if (edit === "give") {
            if (to.startsWith(IN)) {
              const id = await giveToRepository(
                services,
                p,
                number,
                to.slice(IN.length),
                ends.until,
              );
              return done("gave", { repo: String(id) });
            }
            const id = await giveToAgent(
              services,
              p,
              number,
              to,
              ends.until,
              passOn,
            );
            return done("gave", {
              agent: String(id),
              ...(passOn
                ? {}
                : lostQuery(losesBelow(usesOf(held.agents), id, Date.now()))),
            });
          }
          if (edit === "about")
            await changeAccountKey(services, p, number, { version, about });
          else if (edit === "key")
            await changeAccountKey(services, p, number, { version, ...sent });
          else if (
            where !== undefined &&
            "place" in where &&
            (pasted || !samePlace(where.place, held.where))
          )
            await changeAccountKey(services, p, number, {
              version,
              where: where.place,
              ...sent,
            });
          return done(
            edit === "where" ? "moved" : edit === "key" ? "replaced" : "about",
          );
        } catch (e) {
          const why = refused(e);
          if (why.type === "key-changed") stale = true;
          else
            problems = accountRefusal(why, {
              owner: p.login,
              yours: p.kind === "user",
              key: held.name,
              agent: to === "" ? undefined : to,
              login: () => undefined,
            });
        }
      }
      if (stale) {
        // As it is now, and none of what they typed: it was about another state of the key.
        problems = {};
        open = undefined;
        key = (await accountKey(services, p, number)) ?? held;
      } else if (pasted) problems.key ??= PASTE_AGAIN;
      Astro.response.status = stale ? 409 : 422;
    }
  }

  const now = Date.now();
  const asking = posted === undefined ? askingOf(q) : undefined;
  const give = open !== "give" ? undefined : await giving();
  async function giving(): Promise<KeyView["give"]> {
    const held = key;
    const seeing = posted === undefined && q.get("reach") === "1" && to !== "";
    const [repositories, by] = await Promise.all([
      repositoryChoices(services, p),
      seeing && !to.startsWith(IN) ? whoSteers(services, to) : undefined,
    ]);
    const hasRepo = new Set(held?.repositories.map((r) => r.repoId));
    return {
      having: (held?.agents ?? []).flatMap((h) =>
        ended(h, now) || h.login === undefined ? [] : [h.login],
      ),
      repositories: (repositories ?? [])
        .filter((r) => !hasRepo.has(r.id))
        .map((r) => r.name),
      to: typedTo ?? to,
      until,
      passOn,
      passers: passersOf(usesOf(held?.agents ?? []), to, now),
      steers:
        by !== undefined
          ? { agent: to, by }
          : seeing
            ? { repository: to.slice(IN.length) }
            : undefined,
    };
  }
  /** Pressed beside one that has it: who can have it use the key (?steers=its id). */
  async function steering(): Promise<KeyView["steers"]> {
    const id = q.get("steers");
    const login = key?.agents.find((h) => String(h.agentId) === id)?.login;
    return login === undefined
      ? undefined
      : { agentId: Number(id), by: await whoSteers(services, login) };
  }
  return {
    mode: "key",
    key,
    // Loaded on press, never with a form open.
    uses:
      q.get("uses") === "1" && open === undefined && key.lastUsed !== null
        ? await accountKeyUses(services, p, number, q.get("after"))
        : null,
    open,
    asking,
    also:
      asking === "remove"
        ? await alsoSaved(services, p, key.name, {
            scope: `a${String(p.id)}`,
            number,
          })
        : undefined,
    typed,
    about,
    problems,
    stale,
    did: posted === undefined ? didOf(q, key) : undefined,
    // Those in the form that gives it, once that's been sent, so Cancel leads back with them.
    limits:
      q.get("reach") === "1" || (posted !== undefined && open === "give")
        ? { until, passOn }
        : limitsIn(q, now),
    steers:
      open === undefined && posted === undefined ? await steering() : undefined,
    give,
  };
}

// What /new/program shows and does (githost/program#191): the form's fields from what was typed, from a chat's
// proposal or from the defaults; what the press would make, as the page says it; and the press.
//
// Bounds, in subrequests, the shell's 2 apart: a proposal 1, the owners 2, a repository they have 3 or whether a new one's
// name is free 1, where it could run 2, the lead's name 1, and the press 1.

import type * as Proposal from "@githost/auth/proposal";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import {
  AMOUNT,
  filesIn,
  LEAD,
  leadFor,
  leadNameWrong,
  nameFrom,
  repoNameWrong,
  startedPath,
  type Draft,
} from "../start-program";
import type { Services } from "../services/request";
import {
  choiceOf,
  EITHER_PLACE,
  ON_GITHOST,
  whereChoices,
  type ClaudeHere,
  type WhereChoice,
} from "../where";
import { waysFor, type Way } from "../ways";
import { agentNamed } from "./sessions";
import { amountWords, dollars } from "./start";
import {
  ownersHere,
  pressStart,
  programPlaces,
  readProposal,
  readTarget,
  type ProgramOwner,
  type Target,
} from "./start-program";

/** What a refusal is beside. */
export type RefusedAt =
  | "words"
  | "name"
  | "have"
  | "lead"
  | "amount"
  | "where"
  | "form";

export interface ProgramRefusal {
  readonly at: RefusedAt;
  readonly why: string;
}

/** What's settled because a press made it already. */
export interface Settled {
  readonly repository: boolean;
  readonly words: boolean;
  readonly lead: boolean;
}

/** What the form sends where nothing can run a lead yet: the first way they set up, whichever it is (githost#870). */
export const FIRST_WAY = "first-way";

export interface ProgramPage {
  /** This start's id: the proposal's, or one made for a form that has none. */
  readonly id: string;
  readonly version: number | null;
  readonly draft: Draft;
  /** The app that wrote the proposal; null for the person's own. */
  readonly client: string | null;
  readonly owners: readonly ProgramOwner[];
  /** Whose the program is: the chosen owner, or the repository's. */
  readonly owner: ProgramOwner;
  readonly target: Target | null;
  readonly choices: readonly WhereChoice[];
  /** The ways to give a lead something to run on; null where it has somewhere already, or that can't be read. */
  readonly ways: readonly Way[] | null;
  readonly claude: ClaudeHere | null;
  /** The files the press writes, and those it leaves. */
  readonly files: readonly string[];
  readonly there: readonly string[];
  readonly settled: Settled;
  /** A start that was pressed and stopped partway. */
  readonly unfinished: boolean;
  readonly refused: ProgramRefusal | null;
  /** The chat changed it since: the page links to it as it is now. */
  readonly changed: boolean;
  readonly status: number;
}

/** The field a stop is beside: its files, and the pull request they're in, have none of their own. */
const besideOf = (at: Proposal.StoppedAt): RefusedAt =>
  at === "files" || at === "closed" || at === "unread" ? "form" : at;

const text = (form: FormData, k: string): string => {
  const v = form.get(k);
  return typeof v === "string" ? v : "";
};

const newId = (): string =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const ID = /^[0-9a-f]{32}$/;

/** The form as it was sent. A textarea sends CRLF for each line's end. */
function sent(form: FormData, understood: string): Draft {
  return {
    words: text(form, "words").replace(/\r\n?/g, "\n"),
    understood,
    kind: text(form, "kind") === "have" ? "have" : "new",
    owner: text(form, "owner"),
    name: text(form, "name").trim(),
    visibility: text(form, "visibility") === "public" ? "public" : "private",
    have: text(form, "have").trim(),
    lead: text(form, "lead").trim(),
    amount: text(form, "amount").trim(),
    where: text(form, "where"),
  };
}

/** A stored proposal as the form shows it: the plan once it was pressed, else what was asked. */
function stored(p: Proposal.View, me: string): Draft {
  const { plan } = p;
  const repo = plan?.repository ?? p.repository;
  // Pressed: whether it was one they had. Only asked: whether the chat named one they have.
  const had =
    plan !== null
      ? plan.repository.repoId !== null
      : p.repository?.exists === true;
  const budget = plan?.budget ?? p.budget;
  return {
    words: plan?.words ?? p.words,
    understood: plan?.understood ?? p.understood ?? "",
    kind: had ? "have" : "new",
    owner: repo?.owner ?? me,
    name: had ? "" : (repo?.name ?? nameFrom(p.words)),
    visibility: repo?.visibility ?? "private",
    have: had && repo !== null ? `${repo.owner}/${repo.name}` : "",
    lead: plan?.lead ?? p.lead ?? "",
    amount: budget === null ? AMOUNT : amountWords(budget / 1_000_000).slice(1),
    where: "",
  };
}

/** A page opened with nothing written: from a repository's own link, that one. */
function fresh(url: URL, me: string): Draft {
  const have = url.searchParams.get("repo") ?? "";
  return {
    words: "",
    understood: "",
    kind: have === "" ? "new" : "have",
    owner: url.searchParams.get("owner") ?? me,
    name: "",
    visibility: "private",
    have,
    lead: "",
    amount: AMOUNT,
    where: "",
  };
}

/** Whether somebody named `login` is an agent now (1 call). */
async function taken(s: Services, login: string): Promise<boolean> {
  try {
    await agentNamed(s, login, "retired-too");
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

/**
 * Where a new lead would run, when nobody has said: githost when it can, else a computer that's on. Never a place that
 * would refuse it: the form then asks.
 */
function usual(
  choices: readonly WhereChoice[],
  claude: ClaudeHere | null,
  online: readonly string[],
): string {
  const githost = choices.some((c) => c.value === ON_GITHOST);
  if (githost && claude?.credential?.state === "kept") return ON_GITHOST;
  const on = choices.find((c) => online.includes(c.value));
  return (
    on?.value ??
    (githost
      ? ON_GITHOST
      : (choices.find((c) => c.refused !== true)?.value ?? ""))
  );
}

/**
 * Whether the owner has a repository by that name (1 call), so a name that's taken is said here, before anything is made.
 * One taken meanwhile stops the start, which says the same.
 */
async function repoTaken(
  s: Services,
  owner: string,
  name: string,
): Promise<boolean> {
  s.budget.spend("directory repo by name");
  const held = await repoByName(await s.directory(), owner, name);
  // An old name that still redirects is free to take.
  return held !== undefined && !held.redirected;
}

/** Where the page sends its person instead. */
export interface PageRedirect {
  readonly redirect: string;
}

/** Everything the page reads, for a GET or a POST; or where to go instead. */
export async function programPage(
  s: Services,
  me: { readonly id: number; readonly login: string },
  url: URL,
  form: FormData | null,
): Promise<ProgramPage | PageRedirect | null> {
  const asked = url.searchParams.get("proposal");
  const sentId = form === null ? "" : text(form, "id");
  const id = asked ?? (ID.test(sentId) ? sentId : null);
  const [proposal, owners] = await Promise.all([
    id === null ? null : readProposal(s, id),
    ownersHere(s, me),
  ]);
  // A link to one that has gone, or isn't theirs: the page says it isn't there.
  if (asked !== null && proposal === null) return null;
  // Going on or done: there's nothing to press.
  if (proposal?.state === "started" || proposal?.state === "starting")
    return { redirect: startedPath(proposal.id) };
  if (proposal?.state === "expired" && form === null) return null;

  const first =
    form !== null
      ? sent(form, proposal?.understood ?? "")
      : proposal !== null
        ? stored(proposal, me.login)
        : fresh(url, me.login);
  const made = proposal?.made ?? {};
  const plan = proposal?.plan ?? null;
  const settled: Settled = {
    repository: plan !== null && made.repoId !== undefined,
    words:
      made.commit !== undefined ||
      made.pull !== undefined ||
      made.issue !== undefined,
    lead: made.agentId !== undefined,
  };
  // What a press made can't change here, whatever the form says.
  const before = proposal === null ? null : stored(proposal, me.login);
  let draft: Draft = {
    ...first,
    ...(before !== null && settled.repository
      ? {
          kind: before.kind,
          owner: before.owner,
          name: before.name,
          visibility: before.visibility,
          have: before.have,
        }
      : {}),
    ...(before !== null && settled.words ? { words: before.words } : {}),
    ...(before !== null && settled.lead
      ? { lead: before.lead, amount: before.amount }
      : {}),
  };

  const asksFor =
    draft.kind === "have" && /^[^/\s]+\/[^/\s]+$/.test(draft.have);
  const target = asksFor ? await readTarget(s, draft.have) : null;
  const mine = owners[0]!;
  const owner =
    (target !== null
      ? owners.find((o) => o.id === target.ownerId)
      : owners.find(
          (o) => o.login.toLowerCase() === draft.owner.toLowerCase(),
        )) ?? mine;
  const theirs = target === null || owner.id === target.ownerId;

  const starting = form !== null && text(form, "action") === "start";
  const stopped = form === null ? (proposal?.stopped ?? null) : null;
  const name = draft.lead === "" ? LEAD : draft.lead;
  // The name an earlier press asked for may be held by this start's own lead: the press itself tells which.
  const mayBeOurs =
    plan !== null && plan.lead === name && plan.repository.ownerId === owner.id;
  const [{ claude, runners, inCodespaces }, nameTaken] = await Promise.all([
    programPlaces(s, owner),
    mayBeOurs || leadNameWrong(name) !== null
      ? false
      : taken(s, `${owner.login}/${name}`),
  ]);
  const choices = whereChoices({
    runners,
    // A program's lead is an organization's or a person's agent; its start form offers the computers it may use, and
    // a person's own codespaces, any of them: one alone is chosen on its lead's page once it's made.
    codespaces: [],
    inCodespaces,
    claude,
    maySet: true,
    whose: owner.org ? `${owner.login}'s` : "your",
    starting: true,
  });
  const ways = waysFor({
    runners,
    codespaces: [],
    inCodespaces,
    claude,
    maySet: true,
    owner: { login: owner.login, org: owner.org, mine: !owner.org },
  });
  const online = runners.filter((r) => r.online).map((r) => r.id);
  // A place this owner hasn't got, as after another owner was chosen, is no choice.
  const where = choices.some((c) => c.value === draft.where)
    ? draft.where
    : plan !== null && form === null
      ? (choices.find(
          (c) =>
            JSON.stringify(choiceOf(c.value)) === JSON.stringify(plan.place),
        )?.value ?? usual(choices, claude, online))
      : usual(choices, claude, online);
  const repoName = target?.name ?? draft.name;
  draft = {
    ...draft,
    owner: owner.login,
    where,
    lead: draft.lead !== "" ? draft.lead : leadFor(repoName, nameTaken),
  };

  const files =
    settled.words && plan !== null
      ? plan.files
      : target !== null
        ? target.missing
        : filesIn("roles");
  const page: ProgramPage = {
    id: id ?? newId(),
    version: proposal?.version ?? null,
    draft,
    client: proposal?.client ?? null,
    owners,
    owner,
    target,
    choices,
    ways,
    claude,
    files,
    there: target?.there ?? [],
    settled,
    unfinished: plan !== null,
    // Opened after it stopped: why, beside what puts it right.
    refused:
      stopped === null ? null : { at: besideOf(stopped.at), why: stopped.why },
    changed: false,
    status: 200,
  };
  const refuse = (
    at: RefusedAt,
    why: string,
    more: Partial<ProgramPage> = {},
  ): ProgramPage => ({
    ...page,
    ...more,
    refused: { at, why },
    status: 422,
  });
  /** What's wrong with the repository they have; null when nothing is. */
  const haveWrong =
    draft.kind !== "have"
      ? null
      : draft.have === ""
        ? "Name the repository, as owner/name."
        : target === null
          ? `There's no repository ${draft.have} you can read.`
          : !theirs
            ? `${target.owner}/${target.name} isn't yours or an organization's you own. A program's lead belongs to the repository's owner.`
            : target.archived
              ? `${target.owner}/${target.name} is archived, so nothing can be added to it.`
              : null;
  if (!starting)
    // Looking again at a repository says what's wrong with it; an empty form isn't wrong yet.
    return haveWrong !== null && draft.have !== ""
      ? refuse("have", haveWrong)
      : page;

  if (draft.words.trim() === "")
    return refuse("words", "Say what you want made.");
  if (haveWrong !== null) return refuse("have", haveWrong);
  if (draft.kind === "new") {
    if (draft.name === "") {
      const suggested = nameFrom(draft.words);
      return refuse(
        "name",
        suggested === ""
          ? "Give the repository a name."
          : `It would be named ${suggested}. Change that if you like, then press Start.`,
        { draft: { ...draft, name: suggested } },
      );
    }
    const wrong = repoNameWrong(draft.name);
    if (wrong !== null) return refuse("name", wrong);
    // The name an earlier press asked for may be held by this start's own repository: its steps tell which.
    const asked = plan?.repository;
    if (
      !settled.repository &&
      (asked?.ownerId !== owner.id || asked.name !== draft.name) &&
      (await repoTaken(s, owner.login, draft.name))
    )
      return refuse(
        "name",
        `There's a repository named ${owner.login}/${draft.name} already. Give this one another name, or choose \u201cOne you have\u201d to start in it.`,
      );
  }
  const leadWrong = leadNameWrong(draft.lead);
  if (leadWrong !== null) return refuse("lead", leadWrong);
  if (nameTaken && first.lead !== "")
    return refuse(
      "lead",
      `There's an agent named ${owner.login}/${draft.lead} already. Give this one another name.`,
    );
  if (nameTaken)
    return refuse(
      "lead",
      `You have an agent named ${LEAD} already, so this one would be ${draft.lead}. Change that if you like, then press Start.`,
    );
  const amount = dollars(draft.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    return refuse(
      "amount",
      "A budget is a number of dollars above zero, as 20 or 12.50.",
    );
  // As the page was drawn: a way set up in another tab since is one the lead begins on.
  const open = text(form, "where") === FIRST_WAY;
  const place = choiceOf(draft.where);
  if (!open && (place === null || choices.length === 0))
    return refuse("where", "There's nowhere for it to run yet.");
  const kept =
    claude?.credential?.state === "kept" ||
    claude?.credential?.state === "unsure";
  if (
    !open &&
    place !== null &&
    !kept &&
    (place.place === "githost" ||
      (place.place === EITHER_PLACE && online.length === 0))
  )
    return refuse(
      "where",
      "Nothing was started: your lead can't run on githost yet. What it needs first is below.",
    );
  // The files and the repository as the page showed them: a page drawn before either changed shows them first.
  if (
    target !== null &&
    !settled.repository &&
    text(form, "shown") !== shownOf(page)
  )
    return refuse(
      "have",
      `This is what a start would add to ${target.owner}/${target.name}. Look it over, then press Start.`,
    );

  const pressing: Proposal.Plan = {
    words: draft.words,
    understood: draft.understood === "" ? null : draft.understood,
    repository:
      settled.repository && plan !== null
        ? plan.repository
        : target !== null
          ? {
              ownerId: target.ownerId,
              owner: target.owner,
              name: target.name,
              visibility: target.visibility,
              repoId: target.repoId,
            }
          : {
              ownerId: owner.id,
              owner: owner.login,
              name: draft.name,
              visibility: draft.visibility,
              repoId: null,
            },
    files,
    lead: draft.lead,
    budget: Math.round(amount * 1_000_000),
    place: open ? null : place,
  };
  try {
    const seen = Number(text(form, "version"));
    await pressStart(s, me, page.id, {
      plan: pressing,
      version:
        proposal === null || !Number.isSafeInteger(seen) || seen < 1
          ? null
          : seen,
    });
    return { redirect: startedPath(page.id) };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.type === "proposal-changed" && plan === null)
      return refuse(
        "form",
        "Claude changed this after you opened it, so nothing was started. Open it again to see what it says now.",
        { changed: true },
      );
    // Nowhere for it to run: said beside where that's chosen.
    if (e.type === "no-codespace")
      return refuse("where", `Nothing was started. ${e.message}`);
    return refuse(
      "form",
      `Nothing was started: ${e.message.replace(/\.$/, "")}.`,
    );
  }
}

/** What the page showed of a repository they have: which, and the files it would add. */
export const shownOf = (p: Pick<ProgramPage, "target" | "files">): string =>
  p.target === null ? "" : [String(p.target.repoId), ...p.files].join("|");

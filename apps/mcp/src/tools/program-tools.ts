// A program somebody means to start, from a chat they connected (githost/program#314): Claude writes down
// what they asked for, the chat says what it would make and the most it can spend, and its link opens
// githost's page with the same proposal, where the person presses Start. Nothing here makes anything
// else: the press hands out access and money, so it's theirs, signed in (auth's proposal-ops requirePresser).
//
// Whatever nobody said is filled in here as the page would fill it (@githost/auth/proposal-defaults) and stored,
// so the chat and the page can't show two different programs.
import * as Proposal from "@githost/auth/proposal";
import * as ProposalClient from "@githost/auth/proposal-client";
import {
  AMOUNT,
  LEAD,
  leadFor,
  nameFrom,
  startProgramPath,
  startedPath,
} from "@githost/auth/proposal-defaults";
import { reposNamesIdsAndLogins } from "@githost/directory/read";
import { readable } from "@githost/repo/reads";
import { PROGRAM_VIEW } from "../ui/ui.ts";
import { iso } from "./collab-kit.ts";
import {
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

const PROPOSAL_PURPOSE = "proposal";
const READS_PURPOSE = "reads";
/** A proposal's id, as auth makes it. */
const ID = /^[0-9a-f]{32}$/;
const MICRO = 1_000_000;

/** Dollars as a person reads them: "$20", "$12.50". */
const dollarWords = (micro: number): string => {
  const usd = micro / MICRO;
  return "$" + (Number.isInteger(usd) ? String(usd) : usd.toFixed(2));
};

/** `budget_usd` in micro-dollars, in whole cents as the page's form has it; why not, as words. */
function budgetOf(a: ToolArgs): number | undefined | string {
  const v = a.budget_usd;
  if (v === undefined) return undefined;
  const cents = typeof v === "number" ? Math.round(v * 100) : 0;
  if (typeof v !== "number" || cents < 1 || Math.abs(v * 100 - cents) > 1e-6)
    return "budget_usd is dollars above zero, to the cent, as 20 or 12.5";
  return cents * (MICRO / 100);
}

/** What the call changes: each undefined where it wasn't said. */
interface Said {
  readonly words: string | undefined;
  readonly understood: string | undefined;
  readonly name: string | undefined;
  /** A repository they have, `owner/name`, to start it in. */
  readonly repository: string | undefined;
  readonly visibility: "private" | "public" | undefined;
  readonly lead: string | undefined;
  readonly budget: number | undefined;
}

function saidOf(a: ToolArgs): Said | string {
  const budget = budgetOf(a);
  if (typeof budget === "string") return budget;
  const { visibility } = a;
  const repository = str(a, "repository");
  if (repository !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repository))
    return "repository is owner/name, one they have";
  if (repository !== undefined && str(a, "name") !== undefined)
    return "name is for a new repository and repository for one they have: give one of them";
  if (
    visibility !== undefined &&
    visibility !== "private" &&
    visibility !== "public"
  )
    return "visibility is private or public";
  return {
    words: str(a, "words"),
    understood: str(a, "understood"),
    name: str(a, "name"),
    repository,
    visibility,
    lead: str(a, "lead"),
    budget,
  };
}

const saysNothing = (s: Said): boolean =>
  Object.values(s).every((v) => v === undefined);

/** A proposal as the tool answers it, with what it would make said in words. */
function shown(
  ctx: ToolContext,
  p: Proposal.View,
  /** They asked to change it, and it's past changing. */
  late = false,
): ToolResult {
  const repo = p.plan?.repository ?? p.repository;
  const owner = repo?.owner ?? ctx.principal.login;
  const full = owner + "/" + (repo?.name ?? "");
  const lead = owner + "/" + (p.plan?.lead ?? p.lead ?? LEAD);
  const budget = p.plan?.budget ?? p.budget ?? Number(AMOUNT) * MICRO;
  const visibility = repo?.visibility ?? "private";
  const exists = p.repository?.exists === true;
  const page =
    ctx.links + (p.plan === null ? startProgramPath(p.id) : startedPath(p.id));
  const data = {
    proposal: p.id,
    state: p.state,
    page,
    words: p.plan?.words ?? p.words,
    understood: p.plan?.understood ?? p.understood,
    repository: full,
    // One they have, which Start adds to, or one it makes.
    exists,
    visibility,
    lead,
    budget_usd: budget / MICRO,
    ...(p.made.issue === undefined
      ? {}
      : { issue: ctx.links + "/" + full + "/issues/" + String(p.made.issue) }),
    ...(p.stopped === null ? {} : { stopped: p.stopped.why }),
    ...(p.state === "open" ? { expires_at: iso(p.expiresAt) } : {}),
  };
  const most =
    dollarWords(budget) + ", for the lead and every agent it starts together";
  const unchanged = late ? "Nothing was changed. " : "";
  switch (p.state) {
    case "started":
      return toolResult(
        false,
        data,
        `${unchanged}Started. ${lead} leads it in ${full}, and may spend at most ${most}. How it's going: ${page}`,
      );
    case "starting":
      return toolResult(
        false,
        data,
        `${unchanged}They pressed Start, and githost is making it now, which takes a few seconds. Ask again with \`proposal\` to see it started: ${page}`,
      );
    case "stopped":
      return toolResult(
        false,
        data,
        `${unchanged}They pressed Start, and it stopped partway: ${p.stopped?.why ?? ""} They can put it right and go on from there, on its page: ${page}`,
      );
    case "expired":
      return toolResult(
        false,
        data,
        "This proposal has run out, and nothing was made. Propose it again, without `proposal`.",
      );
    case "open":
      return toolResult(
        false,
        data,
        [
          "Nothing is made yet. Tell them what Start would make, and give them the link:",
          exists
            ? `- In ${full}, which they have: their words are added to it${visibility === "public" ? ", where anyone can read them" : ""}, with an issue for the lead`
            : `- ${full}, a new ${visibility} repository, with their words in it${visibility === "public" ? ", where anyone can read them" : ""}`,
          `- ${lead}, an agent that leads the work. It can change that repository and nothing else, and may start other agents, which can do no more than it can`,
          `- The most it can spend: ${most}`,
          `They look it over, change what they like and press Start here: ${page}`,
        ].join("\n"),
      );
  }
}

/** What's asked, whole: what was there, what was said over it, and the page's defaults for the rest (1 read). */
async function filled(
  ctx: ToolContext,
  was: Proposal.View | undefined,
  said: Said,
): Promise<Proposal.Ask | string> {
  const words = said.words ?? was?.words;
  if (words === undefined) return "words: what they want made, as they said it";
  // One they have: named now, or before and not swapped for a new one's name.
  const had =
    said.repository ??
    (said.name === undefined && was?.repository?.exists === true
      ? was.repository.owner + "/" + was.repository.name
      : undefined);
  if (had !== undefined) return inTheirs(ctx, was, said, words, had);
  const owner = was?.repository?.owner ?? ctx.principal.login;
  const name = said.name ?? was?.repository?.name ?? nameFrom(words);
  if (name === "")
    return "name: nothing in their words makes a name for the repository, so give it a short one, in letters, digits and hyphens";
  const wanted = said.lead ?? was?.lead ?? LEAD;
  const { byName, logins } = await reposNamesIdsAndLogins(
    ctx.directory,
    [{ owner, name }],
    [],
    [owner + "/" + wanted],
    "retired-too",
  );
  if (byName[0] !== undefined)
    return `name: they have a repository ${owner}/${name} already. Give another name; or to start this in that one, give it as \`repository\`: "${owner}/${name}"`;
  const taken = logins.size > 0;
  if (taken && (said.lead ?? was?.lead ?? null) !== null)
    return `lead: there's an agent named ${owner}/${wanted} already. Give this one another name`;
  return {
    words,
    understood: said.understood ?? was?.understood ?? null,
    repository: {
      owner,
      name,
      visibility: said.visibility ?? was?.repository?.visibility ?? "private",
      exists: false,
    },
    lead: said.lead ?? was?.lead ?? leadFor(name, taken),
    budget: said.budget ?? was?.budget ?? Number(AMOUNT) * MICRO,
  };
}

/**
 * What's asked, in a repository they have (`have`, owner/name): one they can read and that isn't
 * archived, and a lead's name free beside it (2 reads). Whether it's theirs to start in is the page's
 * to say at Start, as it is for anything else they change there.
 */
async function inTheirs(
  ctx: ToolContext,
  was: Proposal.View | undefined,
  said: Said,
  words: string,
  have: string,
): Promise<Proposal.Ask | string> {
  const [o = "", n = ""] = have.split("/");
  const answer = await ctx.call(
    "repo",
    (token) =>
      readable(
        { RepoService: ctx.bindings.RepoService, token },
        { names: [{ owner: o, name: n }], ids: [] },
      ),
    READS_PURPOSE,
  );
  const repo = answer.found[0]?.repo;
  if (repo === undefined)
    return `repository: there's no repository ${have} they can read. Check the name with \`repos\``;
  if (repo.archived)
    return `repository: ${repo.ownerLogin}/${repo.name} is archived, so nothing can be added to it`;
  const owner = repo.ownerLogin;
  const wanted = said.lead ?? was?.lead ?? LEAD;
  const { logins } = await reposNamesIdsAndLogins(
    ctx.directory,
    [],
    [],
    [owner + "/" + wanted],
    "retired-too",
  );
  const taken = logins.size > 0;
  if (taken && (said.lead ?? was?.lead ?? null) !== null)
    return `lead: there's an agent named ${owner}/${wanted} already. Give this one another name`;
  return {
    words,
    understood: said.understood ?? was?.understood ?? null,
    repository: {
      owner,
      name: repo.name,
      visibility: repo.visibility === "public" ? "public" : "private",
      exists: true,
    },
    lead: said.lead ?? was?.lead ?? leadFor(repo.name, taken),
    budget: said.budget ?? was?.budget ?? Number(AMOUNT) * MICRO,
  };
}

const proposeProgram: Tool = {
  name: "propose_program",
  title: "Propose a program",
  description:
    "When this person wants something made and an agent to take it on: write down what they asked for, and get what it would make, the most it can spend, and a link to githost's page with the same proposal. It makes nothing: they look it over there and press Start, which only they can do, so never say it's started until `state` is `started`. " +
    // What helped in trials with invented people (githost/program#314): the last question is untried.
    "What somebody types first is a spark, so talk it over before you propose: ask what you can't guess and would change the work most, one thing at a time, letting each answer choose the next; say back what you think they mean with a concrete case; stop when answers no longer change what you'd write. Last, ask what they already have, or have promised or settled, that an agent starting tomorrow would get wrong if nobody told it. If they'd rather just start, propose it with your guesses marked. " +
    "Call it again with `proposal` and only what changed to change it, or with `proposal` alone to see whether they've started it. Once started, the lead writes on its `issue` what it understood and what it's doing first, and `send` and `comment` reach it.",
  inputSchema: object(
    {
      words: {
        type: "string",
        maxLength: Proposal.MAX_WORDS,
        description:
          "What they want made, in their own words from this chat, not rewritten or summed up: the lead works from these. The page shows them as theirs.",
      },
      understood: {
        type: "string",
        maxLength: Proposal.MAX_UNDERSTOOD,
        description:
          "What you took that to mean, where you talked it over: what they'll get, who for, what must not go wrong, with each guess marked as one. Shown and passed on as yours, not theirs.",
      },
      name: {
        type: "string",
        maxLength: 100,
        description:
          "The new repository's name, in their account. Left out, one is made from their words.",
      },
      repository: {
        type: "string",
        maxLength: 140,
        description:
          "A repository they have, as owner/name, when they want it done there in place of a new one: Start adds their words and the lead to it. The lead belongs to the repository's owner, so it's one of theirs or an organization's they own.",
      },
      visibility: {
        type: "string",
        enum: ["private", "public"],
        description:
          "Private unless they said public. Their words are in it, so anyone can read them in a public one.",
      },
      lead: {
        type: "string",
        maxLength: 39,
        description: 'The lead agent\'s name. Left out, "lead".',
      },
      budget_usd: {
        type: "number",
        exclusiveMinimum: 0,
        description:
          "The most it may spend in US dollars, for the lead and every agent it starts together. Left out, " +
          AMOUNT +
          ". Only an amount they said or agreed to.",
      },
      proposal: {
        type: "string",
        description:
          "One you proposed before, to change it or see how it stands.",
      },
    },
    [],
  ),
  annotations: {
    title: "Propose a program",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
  purpose: PROPOSAL_PURPOSE,
  // Which repository they can read, for one they have.
  otherPurposes: [READS_PURPOSE],
  // The proposal, the repository they have (where it's one), the names, and the write.
  bound: 4,
  write: true,
  view: "show",
  resource: PROGRAM_VIEW,
  async handler(a, ctx) {
    const said = saidOf(a);
    if (typeof said === "string") return badArguments(said);
    const me = { accountId: ctx.principal.id };
    const on = (token: string) => ({
      AccountDomain: ctx.bindings.AccountDomain,
      token,
    });
    const id = str(a, "proposal");
    if (id !== undefined && !ID.test(id))
      return badArguments("proposal: the id an earlier call answered");
    const was =
      id === undefined
        ? undefined
        : await ctx.call("auth", (token) =>
            ProposalClient.getProposal(on(token), me, id),
          );
    // Asked only how it stands, or past changing: how it stands says what to do.
    if (was !== undefined && (saysNothing(said) || was.state !== "open"))
      return shown(ctx, was, !saysNothing(said));
    const ask = await filled(ctx, was, said);
    if (typeof ask === "string") return badArguments(ask);
    return shown(
      ctx,
      await ctx.call("auth", (token) =>
        was === undefined
          ? ProposalClient.createProposal(on(token), me, ask)
          : ProposalClient.changeProposal(on(token), me, was.id, {
              ask,
              version: was.version,
            }),
      ),
    );
  },
};

export { proposeProgram };

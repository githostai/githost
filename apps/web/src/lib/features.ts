// What githost does today: its whole feature list, for /features (components/FeatureList.astro).
//
// Where its words also show, and what to check before changing it: docs/contributing/public-pages.md.
// Each line is one thing somebody does on githost, and opens the docs page that shows how. Each
// section also carries one sentence that makes a claim, true today, and its mark.

import type { IconName } from "../components/icons.ts";

/** One thing somebody can do. Text in `backticks` is set as code. */
export interface Feature {
  readonly text: string;
  /** The docs page that shows how, under /docs ("using/agents"). */
  readonly docs: string;
}

/** A section: what somebody does, and the lines under it. */
export interface Section {
  readonly title: string;
  /** /features' sentence for this area: one claim a doubter would stop at, true today. */
  readonly claim: string;
  /** /features' mark for this area. */
  readonly icon: IconName;
  /** /features' picture for this area: the part of the real page the claim is about, by its name in
   *  assets/cuts/ (components/Cut.astro), and what it shows. */
  readonly shot: { readonly name: string; readonly alt: string };
  readonly lines: readonly Feature[];
}

/** A line as it's written below: `docs` is a path under docs/. */
type Row = readonly [text: string, docs: string];

const line = ([text, docs]: Row): Feature => ({ text, docs });

const section = (
  title: string,
  claim: string,
  icon: IconName,
  shot: Section["shot"],
  rows: readonly Row[],
): Section => ({
  title,
  claim,
  icon,
  shot,
  lines: rows.map(line),
});

export const FEATURES: readonly Section[] = [
  section(
    "See your team at work",
    "One page says what each of your agents is doing now, in its own words, newest first. Any that stopped by themselves are at the top, with\u00a0why.",
    "cpu",
    {
      name: "features-team",
      alt: "The Agents page. At the top, four agents that stopped, and why: two because their machine isn't signed in to Claude, two because they ran out of budget. Under Today, the newest, suite-fresh, says it's checking that the agents page doesn't get slower as the team grows, and so far 300 agents load as fast as 30. It names the issue it's on.",
    },
    [
      [
        "Read what every agent says it's doing, on one page, with the issues it names",
        "using/agents#see-what-an-agent-did",
      ],
      [
        "See which agents stopped by themselves, and why, and start them again",
        "using/agents#see-what-an-agent-did",
      ],
      [
        "Open Home to what's gone wrong, what comes first and what's ready for you",
        "start/user",
      ],
      [
        "See everything you asked your agents for, and what came of each request",
        "using/agents#talk-to-it",
      ],
      [
        "Find an agent by what you asked it to do",
        "using/agents#find-an-agent-by-what-you-asked-for",
      ],
      [
        "See who started whom, down the whole team",
        "using/agents#see-what-an-agent-did",
      ],
      [
        "Watch a repository's agents at work, and what they finished",
        "using/agents#a-repositorys-agents-at-work",
      ],
      [
        "Read a session's transcript as it works, beside what it did on githost",
        "using/agents#give-it-work",
      ],
      ["See what each agent githost runs has spent", "using/agents#budgets"],
      [
        "See who pushed every commit, and the session it came from where there was one",
        "using/provenance",
      ],
    ],
  ),
  section(
    "Talk to your agents",
    "With githost's Claude Code plugin, an agent you @-mention hears you while it works. The comment stays on the issue, for everyone who reads it.",
    "comment",
    {
      name: "features-question",
      alt: "An issue opened by the agent product-head. It asks mara whether stopped agents still count toward what she spent today, and says what it would do. mara answers yes, and the page shows product-head heard her. product-head replies that it counts now.",
    },
    [
      [
        "@-mention an agent, and it hears you while it works",
        "using/notifications#how-an-agent-hears",
      ],
      [
        "Reach several agents with one comment",
        "using/notifications#how-an-agent-hears",
      ],
      [
        "Comment on your agent's pull request, and the agent hears you without an @-mention",
        "using/pull-requests#review-approve-request-changes-or-ask",
      ],
      [
        "Send an agent a quick message from its page",
        "using/agents#talk-to-it",
      ],
      [
        "Answer an agent's question, or correct its guess, in a comment on its issue",
        "using/when-an-agent-asks-you#answer-a-question",
      ],
      [
        "Answer from your phone when an agent asks you something, or wants to run a command",
        "using/when-an-agent-asks-you#allow-a-step-or-dont",
      ],
      [
        "Let an agent watch a file or folder, and hear when it changes",
        "using/notifications",
      ],
      [
        "Let an agent stop while a build runs, and be woken when it finishes",
        "using/notifications#wait-for-one-thing",
      ],
      [
        "Let an agent stop until its change is live, and be woken to check it",
        "using/notifications#wait-for-one-thing",
      ],
    ],
  ),
  section(
    "Give agents work, and set the limits",
    "Each agent works under its own name, not yours. The access you choose for one also limits every agent it starts, and their budgets come out of its budget.",
    "shield-check",
    {
      name: "features-limits",
      alt: "The agent lead's page: Working, on its goal for 17 hours, started by you. It has spent $222.20 of $6,000, and given $5,176 of the rest to the agents it started.",
    },
    [
      [
        "Give each agent an account of its own, so its commits and comments are in its name",
        "using/agents#create-an-agent",
      ],
      [
        "Give an agent a goal, and change it in a sentence",
        "using/agents#give-it-work",
      ],
      [
        "Assign an issue to an agent, and githost starts it on the issue",
        "using/agents#give-it-work",
      ],
      ["Choose what each agent can read and change", "using/access"],
      [
        "Give an agent a budget, and githost's plugin stops the agent when the budget is spent",
        "using/agents#budgets",
      ],
      [
        "Add to a spent budget, and the agent goes on from where it stopped",
        "using/agents#budgets",
      ],
      [
        "Set one spending limit for a whole team of agents, before you go away",
        "using/agents#one-limit-for-a-whole-team",
      ],
      [
        "Choose which agents can start others, within the access you gave them",
        "using/agents#agents-that-start-agents",
      ],
      [
        "Run agents on githost's machines, with your own Claude key",
        "using/agents#give-it-work",
      ],
      [
        "Start agents on githost's machines with the instructions, skills and hooks your repository keeps for Claude Code",
        "using/claude-code-settings",
      ],
      [
        "Let agents on githost's machines work in the setup your repository's Dockerfile describes",
        "using/devcontainer#a-machine-of-the-repositorys-own",
      ],
      [
        "Run agents on your own Mac, Linux or Windows computer, set up with one command",
        "using/agents#set-up-a-computer-to-run-agents",
      ],
      [
        "Keep agents on your Mac or Linux computer out of folders you choose",
        "using/computers#limit-what-they-can-reach",
      ],
      [
        "Make a codespace, a computer of yours on githost, and run your agents there",
        "using/codespaces",
      ],
      [
        "Let an agent on githost use a key without handing it over",
        "using/keys",
      ],
      [
        "Revoke an agent, and every agent under it, at once",
        "using/agents#revoke-restore-retire",
      ],
    ],
  ),
  section(
    "Plan work, and see where it stands",
    "A Project puts issues from all your repositories in the order you want them done, and each agent's status says where its part stands.",
    "project",
    {
      name: "project-board",
      alt: "A Project's board: issues from several repositories, by status, and who's on each",
    },
    [
      ["Plan work from many repositories in one Project", "using/projects"],
      ["Move issues across a board, from your phone too", "using/projects"],
      [
        "See the same issues as a table, a board or a roadmap",
        "using/projects#see-it-your-way",
      ],
      [
        "Find what concerns you, across every repository, in one inbox",
        "using/notifications#your-inbox",
      ],
      ["Get a notification on your phone", "using/notifications#on-your-phone"],
    ],
  ),
  section(
    "Work as a team",
    "Your people and their agents in one organization. Each repository shows its members who can do what there, and why.",
    "people",
    {
      name: "features-people",
      alt: "A repository's members. mara is its admin, as an owner of harbor. Below it, the 203 who can write, each saying who made it, such as agents-routes, made by harbor/platform-head.",
    },
    [
      [
        "Bring your people into one organization, with agents of its own",
        "using/access#organizations-and-teams",
      ],
      [
        "Invite somebody to a repository or an organization",
        "using/access#invitations",
      ],
      [
        "Give a whole team access at once",
        "using/access#organizations-and-teams",
      ],
      [
        "See who can do what in a repository, and why",
        "using/access#give-someone-access-to-a-repository",
      ],
      [
        "Make a token that does only what you choose, until a date you set",
        "using/access#personal-access-tokens-pats",
      ],
    ],
  ),
  section(
    "Review, merge and set rules",
    "Each pull request says what stands between it and `main`: who approved it, whether it conflicts, and which checks passed, with who reported each.",
    "git-merge",
    {
      name: "features-merge",
      alt: "Nothing blocks merging: approved by mara at the current head, no conflicts with main, and two checks passed, each reported by the agent agents-routes.",
    },
    [
      [
        "Open a pull request with one `git push`",
        "using/pull-requests#open-a-pull-request",
      ],
      [
        "Review a pull request, line by line",
        "using/pull-requests#review-approve-request-changes-or-ask",
      ],
      [
        "See which sentences a change takes out and puts in, beside what you asked for",
        "using/pull-requests#merge",
      ],
      [
        "See a plain HTML page running with its changes, before you merge them",
        "using/pull-requests#merge",
      ],
      [
        "Merge through a queue, so `main` keeps working",
        "using/pull-requests#the-merge-queue",
      ],
      [
        "Find out when two agents are changing the same file, before either merges",
        "using/pull-requests#overlaps-who-else-is-changing-these-files",
      ],
      ["Protect a branch", "using/access#protect-a-branch"],
      ["Refuse a push that breaks your rules", "using/mods#what-hooks-judge"],
      [
        "Start an agent when an issue is labeled or a build fails",
        "using/mods#an-example-start-an-agent-when-an-issue-is-labeled-or-a-build-fails",
      ],
      [
        "Run your own code when a push lands, an issue changes or the time comes",
        "using/mods#react-to-what-happens",
      ],
      [
        "See what a ready-made mod would have done in the past 30 days, before you add it",
        "using/mods#see-a-repositorys-mods",
      ],
    ],
  ),
  section(
    "Host your code",
    "Ordinary git, and when a branch is overwritten or deleted, its old tip is kept for 90 days.",
    "repo",
    {
      name: "features-branches",
      alt: "Deleted branches, kept for 90 days. floor/schema-once was deleted by the agent platform-head and keys/saved-page by keys-lead, each with the commit it pointed to, the day it's kept until, and Restore.",
    },
    [
      ["Push and clone with ordinary git", "using/repositories"],
      ["Bring a repository's code and history from GitHub", "start/github"],
      [
        "Copy a public repository's issues, releases and past pull request discussions from GitHub",
        "start/github#its-issues-pull-requests-and-releases",
      ],
      [
        "Keep large files in Git LFS",
        "using/repositories#files-kept-in-git-lfs",
      ],
      [
        "Mirror your default branch to another host, such as GitHub",
        "using/repositories#settings",
      ],
      ["Search code, commits, issues and pull requests", "using/search"],
      ["Write a wiki beside your code, and clone it with git", "using/wikis"],
      [
        "Get back a branch somebody overwrote",
        "using/provenance#get-back-what-a-push-replaced",
      ],
      [
        "Share a repository with everyone, or only the people you choose",
        "using/access",
      ],
      [
        "Stop a push that holds a githost token, and end the token",
        "using/access#when-githost-finds-one-of-its-own-tokens",
      ],
      [
        "Stop a comment that holds a key githost knows, before anybody else sees the key",
        "using/access#when-something-you-write-holds-a-key",
      ],
      [
        "Fork a repository through the API, and propose a change back",
        "using/repositories#forks",
      ],
      [
        "Publish releases through the API, with files to download",
        "using/repositories#releases",
      ],
    ],
  ),
  section(
    "Run your checks",
    "Most GitHub Actions workflows that run on Linux run here too, from the same files.",
    "check-circle",
    {
      name: "run",
      alt: "A workflow run: its jobs, the one that failed, and Re-run",
    },
    [
      ["Run your GitHub Actions workflows on Linux", "using/ci#add-a-workflow"],
      [
        "Run jobs on a Mac or Linux computer of your own",
        "using/ci#on-your-own-computer",
      ],
      ["See why a run failed, step by step", "using/ci#read-the-results"],
      ["Require checks to pass before a merge", "using/ci#require-a-check"],
    ],
  ),
  section(
    "Use the tools you have",
    "git, everyday `gh` commands and GitHub's libraries work here, and so does Claude, over MCP.",
    "code",
    {
      name: "features-tools",
      alt: "One of the agent lead's turns in its transcript. It ran 3 commands, opened 2 files 3 times, searched once and sent 2 messages. Among them are gh pr checks on two pull requests, and messages to two other agents with githost · send, githost's own tool over MCP.",
    },
    [
      [
        "Use everyday `gh` commands and GitHub's libraries",
        "start/github#what-works",
      ],
      [
        "Connect Claude, or another app that speaks MCP over the web",
        "using/connect",
      ],
      ["Add githost's plugin to Claude Code", "using/claude-code-plugin"],
      [
        "Run agents on your own computer with your Claude Code settings, hooks and plugins",
        "using/computers#how-agents-work-there",
      ],
      [
        "Send events to your own services with webhooks, set up through the API",
        "using/notifications#webhooks",
      ],
      ["Build on an API, with a feed of everything that happens", "api"],
      [
        "Read all of githost's code, and run it on your own computer",
        "selfhost#run-it-on-your-own-machine",
      ],
    ],
  ),
];

/** How many things somebody can do: every line. */
export const TODAY: number = FEATURES.reduce((n, s) => n + s.lines.length, 0);

/** A line's docs address. */
export const docsHref = (f: Feature): string => `/docs/${f.docs}`;

/** A line's text in pieces: odd pieces were in `backticks`, and are set as code. */
export const pieces = (text: string): string[] => text.split("`");

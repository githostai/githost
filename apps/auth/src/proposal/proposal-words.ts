// The words a program's start writes (githost/program#191): AGENTS.md, the issue's title and the lead's first
// message, all from what its person said. Pure, and one copy: the page shows what the queued steps
// (proposal-steps.ts) then write.

/** The files a start writes where they aren't there already, and which role the lead starts in. */
export const LEAD_ROLE = "program-lead";
export const AGENTS_FILE = "AGENTS.md";
export const ROLE_FILES = [LEAD_ROLE, "worker", "project-lead"] as const;
export type RoleFile = (typeof ROLE_FILES)[number];

/** A start's files, where the roles are kept in `folder`; `roles` in a repository it makes. */
export const filesIn = (folder: string): string[] => [
  AGENTS_FILE,
  ...ROLE_FILES.map((r) => `${folder}/${r}.md`),
];

/** The most characters the issue's title takes from what they said. */
const TITLE = 100;

/** What they want, as a title: their first sentence, cut at a word where it's long. */
export function titleFrom(words: string): string {
  const line = words
    .trim()
    .split(/[\r\n]/, 1)[0]!
    .trim();
  const sentence = (/^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line).trim();
  if (sentence.length <= TITLE) return sentence;
  const cut = sentence.slice(0, TITLE - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Text somebody wrote, as a quotation. Every line of it: AGENTS.md takes a line that begins with @ as a file to
 * bring in, and a heading of theirs would end the section it's in.
 */
const quoted = (text: string): string =>
  text
    .trim()
    // Markdown ends a line at a lone \r too.
    .split(/\r\n|\r|\n/)
    .map((l) => (l.trim() === "" ? ">" : `> ${l}`))
    .join("\n");

/** The AGENTS.md a start writes: what they said, what stays theirs, and where the work is. */
export function agentsFile(of: {
  readonly name: string;
  readonly person: string;
  readonly words: string;
  readonly understood: string;
}): string {
  const understood =
    of.understood.trim() === ""
      ? ""
      : `What Claude took that to mean, before the work began. These are its words, not ${of.person}'s:

${quoted(of.understood)}

`;
  return `# ${of.name}

## What this is for

${of.person} asked for this, in these words:

${quoted(of.words)}

${understood}What ${of.person} says on the issues since then comes before this. When the purpose gets clearer, write it here.

## What's ${of.person}'s to decide

- What this is for.
- Publishing anything outside this repository.
- Anything that costs money beyond the budget.
- Whatever else they kept for themselves in those words, such as a yes before the work begins.

Everything else is the agents'. Decide it, and say why on the issue.

## Where the work is

- Each piece of work is an issue in this repository. Write what you find there as you go.
- What you're on now is your status.
- How to lead and how to work are the files in the roles folder.
`;
}

/**
 * Their words as code, which closes no issue they name when the pull request is merged ("Fix #12 and #15"). What's
 * code is found by pairs of three backticks (repo's issues-closing.ts), so their words have no three in a row here.
 * Wrapped, since code doesn't wrap by itself.
 */
const fenced = (words: string): string => {
  const lines = words
    .trim()
    .replace(/`{3,}/g, "``")
    .replace(/(?=\S)(?=.{73})(.{1,72}) +/g, "$1\n");
  return "```text\n" + lines + "\n```";
};

/**
 * The pull request a start's files come in, where the branch takes them no other way. Whoever reviews it may never have
 * heard of the program, so it says what the files are, who reads them and what merging it starts.
 */
export function pullWords(of: {
  readonly person: string;
  /** The lead's login. */
  readonly lead: string;
  readonly words: string;
  readonly files: readonly string[];
}): { readonly title: string; readonly body: string } {
  const about: Readonly<Record<string, string>> = {
    [LEAD_ROLE]: "how the agent leading the work goes about it",
    "project-lead": "how an agent leading one part of it does",
    worker: "how an agent doing one piece of it does",
  };
  const says = (path: string): string =>
    path === AGENTS_FILE
      ? "what this is for. Every agent that works in this repository reads it first"
      : (about[path.replace(/^.*\//, "").replace(/\.md$/, "")] ?? "a role");
  return {
    // Never their words: a squash merge puts the title in its commit, and "Fix #12" there closes #12.
    title: `Start a program led by ${of.lead}`,
    body: `${of.person} wants agents to do this work, in this repository:

${fenced(of.words)}

These files are the instructions those agents will follow, and nothing else changes:

${of.files.map((path) => `- \`${path}\`: ${says(path)}.`).join("\n")}

**When this is merged,** an agent, \`${of.lead}\`, starts on that work by itself. It can change code, issues and pull requests in this repository and nothing anywhere else, by the same branch rules as this one. It may start other agents, which can do no more than it can, and together they stop once the budget ${of.person} gave them is spent.

Change the files here first if they should say something else: the agents follow what's merged. **If you close this instead,** nothing starts.
`,
  };
}

/** What the lead starts on, after its goal. The first page somebody sees is what this asks for. */
export function firstMessage(of: {
  readonly person: string;
  readonly issue: string;
  readonly amount: string;
  readonly understood: string;
  /** AGENTS.md is an earlier press's, with these words as they were then. */
  readonly older: boolean;
}): string {
  const understood =
    of.understood.trim() === ""
      ? ""
      : `

Before this began, Claude talked it over with them and wrote down what it understood. It's Claude's reading, so check it against their own words:

${quoted(of.understood)}`;
  return `${of.person} has just asked for this, on ${of.issue}, and is about to look at how you took it, probably on a phone. Where their words ask for something else than this message does, do what they asked.

Before anything else, write one comment on ${of.issue}, about 150 words, under two headings:

### What I understood
A few lines about what they'll get, which they can check at a glance. Where a line is something they said, just say it. Where they left something open and you had to choose, begin it with "My guess:" and say in a few words what it rests on. What they did say is never a guess.

### What I'm doing first
What you're starting on, ending in something they'll be able to look at. If what you make will cost them money beyond the budget, or go on costing once it's done, say what and about how much. If it won't, leave that out.

They can put any of it right in one sentence, and they don't have to answer anything you haven't asked. You have ${of.amount} for all of this, and so do the agents you start. If what they asked for is much bigger than that buys, say so there, and say what it does buy.

Then carry on without waiting, unless they said to wait for them, or to ask where something is unclear and something is. Waiting for their yes doesn't depend on anything being unclear. In either case, ask in that comment, mentioning them, with \`asks: true\`, say under the second heading what you'll start once they answer, and end your turn with nothing started. Their answer wakes you. What they say arrives on the issue.

That first comment stays the one place that says the whole of it, for somebody who comes back after two days. When something they say, or something you find out, changes what you understood, edit it so it's true again: put the line right, and take out a guess that's settled. Editing notifies nobody. Then answer them in a comment of its own that says only what's different now, in a sentence or two with no heading: they've read the rest. The page they're looking at shows both.

If you share the work out, how is yours to judge: subagents start at once and share your name, folder, page, budget and write limit, while an agent you start with \`start_agent\` has its own of each, and ${of.person} can see it.

As the work gets somewhere they can see, keep that first comment current too. In place of its second heading, put:

### How it's going
What's done, with a link to look at it, what's being worked on, and what's left. If you or anyone you gave work to went past what they asked, such as using something of theirs they hadn't named, say what and why.

When you need something from them later on, ask in a comment of its own that mentions them, with \`asks: true\`, under one heading, and go on with what doesn't need it:

### What I need from you
What to do or decide, where, and what waits for it. If the money won't last for what's left, that's one of these, as soon as you can tell: how much more, and what goes undone without it.

Mention them only when you ask: their page then says you have a question for them.

When it's done, write one more comment, under one heading:

### What's ready
Start with the thing they'd most want to try, in one sentence that begins "You can" and links to the thing itself: "You can [browse all fifteen birds](the page's address), on your phone too." Open that link first, to see that it works. How it went, and anything they should know, comes after that. A repository or a Project you made on their account is theirs, sits in their lists and stays until somebody deletes it, so say what you made there and what became of it. If they've said it isn't done yet, say what you changed for that.

Then say so with \`goal_done\`, and name what you made as its evidence: the page's own address, as a \`deployment\`, or the pull request. That's the link they press to see it, beside Done and Not yet. If all that's left is for them to try it, it's done: Done and Not yet are how they tell you.${
    of.older
      ? `

${AGENTS_FILE} has an earlier version of their words. The issue has them as they are now, so put ${AGENTS_FILE} right first.`
      : ""
  }${understood}`;
}

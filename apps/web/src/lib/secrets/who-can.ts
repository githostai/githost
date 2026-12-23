// Who can use a Claude API key and where it goes, in words, from its form's own fields: what the short form for one says
// in place of asking (githost#870). The page says it as it opens, and again in the browser as a choice changes.

export interface WhoFields {
  /** The organization whose key it is; undefined for a person's own. */
  readonly org: string | undefined;
  /** A person's: which of their agents. */
  readonly agents: "all" | "selected";
  readonly agentCount: number;
  /** An organization's: which repositories. */
  readonly visibility: "all" | "private" | "selected";
  readonly repoCount: number;
  /** Held back: agents use it and never see it. */
  readonly held: boolean;
  /** One to a line, as typed. */
  readonly hosts: string;
}

/** Who has it, and whether that's one agent or more; undefined while nobody does. */
function has(f: WhoFields): { words: string; one: boolean } | undefined {
  if (f.org !== undefined) {
    if (f.visibility === "selected" && f.repoCount === 0) return undefined;
    if (f.visibility === "all")
      return {
        words: `All of ${f.org}'s agents can use this key, wherever they work.`,
        one: false,
      };
    const where =
      f.visibility === "private"
        ? `a private or internal repository of ${f.org}'s`
        : "a repository you chose";
    return {
      words: `${f.org}'s agents that work in ${where} can use this key. An agent works in its goal's repository, or, with no goal in one, in the only one it can write to.`,
      one: false,
    };
  }
  if (f.agents === "all")
    return { words: "All your agents can use this key.", one: false };
  if (f.agentCount === 0) return undefined;
  return f.agentCount === 1
    ? { words: "The agent you chose can use this key.", one: true }
    : {
        words: `The ${String(f.agentCount)} agents you chose can use this key.`,
        one: false,
      };
}

export function whoCanUse(f: WhoFields): string {
  const who = has(f);
  if (who === undefined)
    return f.org === undefined
      ? "No agent can use this key until you choose one."
      : "No agent can use this key until you choose a repository.";
  if (!f.held)
    return `${who.words} ${who.one ? "It can" : "They can"} read it, too.`;
  const hosts = f.hosts.split(/\s+/).filter((h) => h !== "");
  const unseen = who.one ? "That agent never sees it" : "None of them sees it";
  return `${who.words} ${unseen}${
    hosts.length === 0
      ? "."
      : `, and githost sends it only to ${new Intl.ListFormat("en").format(hosts)}.`
  }`;
}

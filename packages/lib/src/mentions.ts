// Whom a text mentions, as GitHub reads one.

/** `@name` or an agent's `@owner/name`: not inside a word, an email or code. */
const MENTION =
  /(?<![\w@/.`])@([a-z0-9][a-z0-9-]{0,38}(?:\/[a-z0-9][a-z0-9._-]{0,38})?)(?![\w-])/gi;

/** The names one text can mention, at most: the rest are text. */
const MAX_NAMED = 50;

/** The @names `text` mentions outside code, in lower case, each once, in order: at most MAX_NAMED. */
function mentionsOf(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const out = new Set<string>();
  for (const m of prose.matchAll(MENTION)) {
    const name = m[1];
    if (name !== undefined) out.add(name.toLowerCase());
    if (out.size >= MAX_NAMED) break;
  }
  return [...out];
}

export { MAX_NAMED, mentionsOf };

// Whose words a notification quotes, and so whom its line names (githost/githost#157). Pure.
//
// A thread's actor is whoever did something there last. The words it quotes are the ones that mention the reader,
// which somebody else may have written.

/** What was said there since the reader last looked, as far as quoting it goes. */
interface ThreadSaid {
  readonly author: string | null;
  readonly quote: string;
  readonly mentions_you: boolean;
}

/** Who wrote what's quoted, as a line names them. */
export interface Writer {
  readonly login: string;
  readonly type: "Bot" | "User";
  /** Whom an agent acts for. */
  readonly owner?: string | undefined;
}

/** Words that mention the reader, read already: the Inbox holds them, the thread doesn't. `writer` is undefined where no name was found. */
export interface Asked {
  readonly words: string;
  readonly writer: Writer | undefined;
}

/** What a line quotes, and who wrote it where that's known. */
export interface Quoted<S> {
  /** What was said there since they last looked, where that's what is quoted. */
  readonly said: S | undefined;
  readonly words: string;
  readonly writer: Writer | undefined;
}

/** An agent's login is its owner's and its own: `mara/schema-follow`. */
export function writerNamed(login: string): Writer {
  const slash = login.indexOf("/");
  return slash === -1
    ? { login, type: "User" }
    : { login, type: "Bot", owner: login.slice(0, slash) };
}

/**
 * What to quote of a thread: words that mention the reader, those of `waits` first, who can't go on without an answer;
 * else the newest said; else what they've read there and not answered (`asked`, newest first).
 */
export function quotedOf<S extends ThreadSaid>(
  said: readonly S[],
  asked: readonly Asked[],
  waits: string | undefined,
): Quoted<S> {
  const item =
    said.find((w) => w.mentions_you && w.author === waits) ??
    said.find((w) => w.mentions_you) ??
    said.at(-1);
  if (item !== undefined)
    return {
      said: item,
      words: item.quote,
      writer: item.author === null ? undefined : writerNamed(item.author),
    };
  const read = asked.find((a) => a.writer?.login === waits) ?? asked[0];
  return {
    said: undefined,
    words: read?.words ?? "",
    writer: read?.writer,
  };
}

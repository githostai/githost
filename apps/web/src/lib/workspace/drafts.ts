// What somebody typed and hasn't saved, kept on the machine too, so that a closed window or a lost laptop doesn't take
// it (program#489). `/-/machine/draft`, lib/machine.ts, says what each call answers. Each window keeps its own under a
// name it makes up on loading, so a laptop's and a phone's never take each other's place.
import { machineUrl, type Whose } from "../machine-view.ts";

/** Words left unsaved, with the file as it was when they were typed, to be brought into what it is now. */
export interface Draft {
  readonly base: string;
  readonly text: string;
}

export interface DraftAt {
  readonly path: string;
  readonly tab: string;
  readonly etag: string;
  /** When, in milliseconds. */
  readonly at: number;
}

let made: string | undefined;
/** This window's name for its own. Made when it's first wanted, since a Worker drawing the page may not make one. */
export const thisWindow = (): string => (made ??= crypto.randomUUID());

const call = async (
  whose: Whose,
  query: Record<string, string>,
  put?: unknown,
): Promise<Response | null> =>
  fetch(machineUrl(whose, "draft", query), {
    credentials: "same-origin",
    ...(put === undefined
      ? {}
      : {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(put),
        }),
  }).catch(() => null);

/**
 * Sends one file's words, one send at a time and the newest last. `base` goes with the first and whenever the file
 * changed under them, since it's as long as the file.
 */
export class DraftSender {
  readonly #whose: Whose;
  readonly #path: string;
  readonly #others = new Set<string>();
  #sentBase: string | undefined;
  #there: string | undefined;
  #next: (() => Promise<void>) | undefined;
  #going: Promise<void> | undefined;

  constructor(whose: Whose, path: string) {
    this.#whose = whose;
    this.#path = path;
  }

  /** Copies from other windows whose words this one has now: they go once this one's are there, or in the file. */
  takeOver(tab: string): void {
    if (tab !== thisWindow()) this.#others.add(tab);
  }

  async #letOthersGo(): Promise<void> {
    for (const tab of this.#others)
      if (await letGo(this.#whose, this.#path, tab)) this.#others.delete(tab);
  }

  /** Whether the machine has these very words, so that closing the window loses nothing. */
  has(text: string): boolean {
    return this.#there === text;
  }

  /** Until everything asked for so far is done. */
  async #run(): Promise<void> {
    if (this.#next === undefined) return this.#going;
    const all = async (): Promise<void> => {
      while (this.#next !== undefined) {
        const go = this.#next;
        this.#next = undefined;
        await go();
      }
      this.#going = undefined;
    };
    this.#going ??= all();
    await this.#going;
  }

  /** `typed` is this person's own typing; without it, only somebody else's change moved the words, and nobody is here. */
  send(etag: string, draft: Draft, typed: boolean): Promise<void> {
    this.#next = async () => {
      const put = (base: boolean): Promise<Response | null> =>
        call(
          this.#whose,
          {
            path: this.#path,
            tab: thisWindow(),
            ...(typed ? {} : { auto: "1" }),
          },
          { etag, text: draft.text, ...(base ? { base: draft.base } : {}) },
        );
      let res = await put(this.#sentBase !== etag);
      if (res?.status === 409) res = await put(true);
      this.#sentBase = res?.ok === true ? etag : undefined;
      this.#there = res?.ok === true ? draft.text : undefined;
      if (res?.ok === true) await this.#letOthersGo();
    };
    return this.#run();
  }

  /** They're in the file, or let go. */
  forget(): void {
    const sent = this.#sentBase !== undefined || this.#going !== undefined;
    this.#next = async () => {
      this.#sentBase = undefined;
      this.#there = undefined;
      if (sent) await letGo(this.#whose, this.#path, thisWindow());
      await this.#letOthersGo();
    };
    void this.#run();
  }
}

export async function letGo(
  whose: Whose,
  path: string,
  tab: string,
): Promise<boolean> {
  const res = await call(whose, { path, tab, act: "remove", auto: "1" }, null);
  return res?.ok === true || res?.status === 404;
}

/** Every file here that this person has unsaved words in, from any window, the newest first. */
export async function draftsHere(whose: Whose): Promise<readonly DraftAt[]> {
  const res = await call(whose, { auto: "1" });
  return res?.ok === true
    ? ((await res.json()) as { readonly drafts: readonly DraftAt[] }).drafts
    : [];
}

export async function readDraft(
  whose: Whose,
  path: string,
  tab: string,
): Promise<Draft | undefined> {
  const res = await call(whose, { path, tab });
  return res?.ok === true ? ((await res.json()) as Draft) : undefined;
}

// The question whether an agent may run something, as its person's page shows it (githost/githost#841).

/** What became of it, as far as githost knows now. */
type Stands =
  | { readonly kind: "open" }
  /** Pressed, and the agent's side hasn't said it has the answer. */
  | { readonly kind: "sending" }
  /** The agent's side took the answer. */
  | { readonly kind: "allowed" | "refused" }
  /** Pressed, and it can't have got there; still open. `why` goes on a sentence: "studio is offline". */
  | { readonly kind: "unreached"; readonly why: string }
  /** Answered in its own terminal first. */
  | { readonly kind: "elsewhere"; readonly at: number }
  /** Its session slept or ended, and the question with it. */
  | { readonly kind: "gone" };

interface AskedToRun {
  readonly id: string;
  /** Of the words shown: an answer names it, so it answers these and no others. */
  readonly digest: string;
  /** All of it, unless `hidden`; null once it's settled, when githost keeps the words no more. */
  readonly command: string | null;
  /** The folder it runs in, as its computer names it; null where Claude Code didn't say. */
  readonly folder: string | null;
  /** Claude's own line on what it's for. */
  readonly reason: string | null;
  /** Why some of it isn't here, and so can't be allowed here: a secret masked, or too long to carry. */
  readonly hidden: "masked" | "long" | null;
  readonly since: number;
  readonly stands: Stands;
}

export type { AskedToRun, Stands };

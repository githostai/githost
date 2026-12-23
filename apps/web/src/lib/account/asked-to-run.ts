// The question whether an agent may run something, as its person's page shows it (githost/githost#841).

/** What became of it, as far as githost knows now. */
type Stands =
  | { readonly kind: "open" }
  /** Pressed, and the agent's side hasn't said it has the answer. */
  | { readonly kind: "sending" }
  /** The agent's side said that the step started, or that it ended with the refusal: never on a press alone. */
  | { readonly kind: "allowed" | "refused" }
  /** Pressed, and it can't have got there; still open. `why` goes on a sentence: "studio is offline". */
  | { readonly kind: "unreached"; readonly why: string }
  /** Answered in its own terminal first. `late` when this page's answer came after, and so changed nothing. */
  | { readonly kind: "elsewhere"; readonly at: number; readonly late: boolean }
  /** The agent's side took the answer, and hasn't said how it ended: its computer may have dropped just then. */
  | { readonly kind: "unknown" }
  /** Its session slept or ended, and the question with it. */
  | { readonly kind: "gone" };

interface AskedToRun {
  readonly id: string;
  /** Of the words shown: an answer names it, so it answers these and no others. Null where some are masked. */
  readonly digest: string | null;
  /** Claude Code's name for the tool: "Bash", "Edit". */
  readonly tool: string;
  /** What the tool was given, as the JSON its computer sent; null once settled, or where it was too long to carry. */
  readonly input: string | null;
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

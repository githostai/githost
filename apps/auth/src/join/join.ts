// The join aspect of the Account Domain: adding a computer with a code
// (docs/contributing/runners.md, "Joining a computer"). The account's page makes the code, the
// computer answers it, and both sides say yes; then the computer collects its credential.

/** How long a code lasts. */
const TTL_MS = 15 * 60_000;
/** Most codes an account has open at once. */
const MAX_OPEN = 5;
/** The code's letters: 32, none that read alike. I, L and O are typed for 1, 1 and 0. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LETTERS = 12;
const CODE = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const GROUP = 4;
/** The secret a computer makes: 32 bytes, hex. */
const SECRET = /^[0-9a-f]{64}$/;
/** A join's id: the account it's at, then 128 bits. */
const ID = /^([1-9]\d{0,14})-[0-9a-f]{32}$/;
/** Most accounts the page's yes may let start agents on the computer. More go on its list after. */
const MAX_OTHERS = 10;
/** Most characters kept of what a computer calls itself and its system. */
const MAX_SAID = 100;

/** A join as stored. */
type JoinRow = {
  accountId: number;
  id: string;
  codeHash: string;
  madeBy: number;
  madeAt: number;
  expiresAt: number;
  secretHash: string | null;
  name: string | null;
  system: string | null;
  capacity: number | null;
  ip: string | null;
  place: string | null;
  words: string | null;
  answeredAt: number | null;
  allowedAt: number | null;
  addedBy: number | null;
  addedAt: number | null;
  runnerId: string | null;
  refusedAt: number | null;
  refusedBy: JoinRefusedBy | null;
  others: string | null;
  /** The token the yes came on; null for a person signed in themselves. */
  addedThrough: string | null;
  /** The name whoever said yes gave it; null: what it calls itself. */
  givenName: string | null;
};

/**
 * Where a join stands: no computer yet (`open`); one answered and its person hasn't said yes there
 * (`asking`); they have, and the page is to say (`ready`); the page said yes and the computer hasn't
 * collected (`adding`); it has (`added`); or either said no (`refused`).
 */
type JoinState = "open" | "asking" | "ready" | "adding" | "added" | "refused";

/** Who said no: the page that made the code, or the person at the computer. */
type JoinRefusedBy = "page" | "computer";

/** What a computer says of itself, and where it answered from. The first two are only its word. */
interface JoinComputer {
  readonly name: string;
  readonly system: string;
  readonly ip: string;
  /** Roughly where, as Cloudflare says; "" where it doesn't. */
  readonly place: string;
  /**
   * The three words its terminal shows. Null to a token: a yes on a token must bring them from the computer
   * itself, so a code given away can't add a computer nobody looked at.
   */
  readonly words: readonly string[] | null;
  readonly answeredAt: number;
}

/** A join as its page shows it. */
interface JoinView {
  readonly id: string;
  readonly state: JoinState;
  readonly expiresAt: number;
  readonly computer: JoinComputer | null;
  /** The name whoever said yes gave it, in place of what it calls itself; null: none. */
  readonly givenName: string | null;
  /** The runner it became, once the page said yes. */
  readonly runnerId: string | null;
  /** How many besides whoever said yes may start agents on it, as that yes said. */
  readonly others: number;
  /** Who said no, once it's refused: null where neither side did, or before that was recorded. */
  readonly refusedBy: JoinRefusedBy | null;
}

/** POST /joins: the code, shown this once. */
interface JoinMade {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: number;
}

/** What a computer sends with a code, and where api saw it come from. */
interface JoinAnswerBody {
  readonly code: string;
  readonly secret: string;
  readonly name: string;
  readonly system: string;
  readonly capacity: number | null;
  readonly ip: string;
  readonly place: string;
}

/** What it's told: whose code it is, and the words its page shows too. */
interface JoinAnswered {
  readonly join: string;
  readonly account: string;
  /** Which settings list its computers: a person's own, or the organization's. */
  readonly accountType: "Organization" | "User";
  readonly words: readonly string[];
  /** Seconds left: the computer's clock may be wrong. */
  readonly expiresIn: number;
}

type JoinCollected =
  | { readonly state: "waiting" | "refused" }
  | { readonly state: "joined"; readonly id: string; readonly token: string };

/** A code as a person reads it: XXXX-XXXX-XXXX. */
const shownCode = (code: string): string =>
  [0, 1, 2].map((i) => code.slice(i * GROUP, (i + 1) * GROUP)).join("-");

/** A typed code as it was made, or undefined for what can't be one. */
function plainCode(typed: string): string | undefined {
  const code = typed
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return CODE.test(code) ? code : undefined;
}

/** A code drawn without bias: 32 letters divide a byte evenly. */
const drawCode = (): string =>
  [...crypto.getRandomValues(new Uint8Array(CODE_LETTERS))]
    .map((byte) => ALPHABET.charAt(byte % ALPHABET.length))
    .join("");

/** The account a join's id names, or undefined for what isn't one. */
function accountOf(id: string): number | undefined {
  const account = ID.exec(id)?.[1];
  return account === undefined ? undefined : Number(account);
}

/** What a computer said, fit to show: no control or direction characters, spaces folded, and not long. */
const said = (text: string): string =>
  text
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SAID);

function stateOf(row: JoinRow, collected: boolean): JoinState {
  if (row.refusedAt !== null) return "refused";
  if (row.answeredAt === null) return "open";
  if (row.allowedAt === null) return "asking";
  if (row.addedAt === null) return "ready";
  return collected ? "added" : "adding";
}

/** Who else the page's yes lets start agents on it. */
const othersOf = (row: JoinRow): readonly number[] =>
  row.others === null ? [] : (JSON.parse(row.others) as number[]);

function viewOf(
  row: JoinRow,
  collected: boolean,
  showWords: boolean,
): JoinView {
  return {
    id: row.id,
    state: stateOf(row, collected),
    expiresAt: row.expiresAt,
    computer:
      row.answeredAt === null
        ? null
        : {
            name: row.name ?? "",
            system: row.system ?? "",
            ip: row.ip ?? "",
            place: row.place ?? "",
            words: showWords ? (row.words ?? "").split(" ") : null,
            answeredAt: row.answeredAt,
          },
    givenName: row.givenName,
    runnerId: row.runnerId,
    others: othersOf(row).length,
    refusedBy: row.refusedBy,
  };
}

export type {
  JoinRow as Row,
  JoinState as State,
  JoinRefusedBy as RefusedBy,
  JoinComputer as Computer,
  JoinView as View,
  JoinMade as Made,
  JoinAnswerBody as AnswerBody,
  JoinAnswered as Answered,
  JoinCollected as Collected,
};
export {
  MAX_OPEN,
  MAX_OTHERS,
  SECRET,
  TTL_MS,
  accountOf,
  drawCode,
  othersOf,
  plainCode,
  said,
  shownCode,
  viewOf,
};

// The port aspect of the Account Domain: a person's browser let into a port of a machine, an agent's or a
// codespace of their own, at that port's own address (program#474; lib's app-address.ts). The address is on
// another domain, so githost's session never reaches it. What does:
//
// 1. githost's page, where the person is signed in, has their Account mint a one-use code, bound to that
//    machine, port and browser (POST /ports/code), and sends the browser to the address with it.
// 2. The ports Worker there trades it for a pass (POST /ports/pass), which it keeps in a cookie of that
//    address alone. A pass opens that one port, and nothing on githost.
// 3. With the pass, the Worker asks the machine's Account for a grant (POST /ports/grant): that the pass
//    still stands and that they may open the machine now. For an agent's machine that's the agent's Account,
//    which asks the person's for the pass (POST /ports/check) and decides by the machine rule. For a codespace
//    of a person's own it's that person's, which holds both the pass and the codespace, and decides as its
//    page does (codespace-open-ops.ts requireOpener): a pass of anyone else's finds no codespace of that name.
//    A grant lives a minute (lib's port-grant.ts), and so does any change of either.

import type { AppAddress } from "@githost/lib/app-address";

/** One port of one machine, as its address names it. */
type PortAt = AppAddress;

/** What a code is minted for: the port, the browser it's for and where in the app it was going. */
type PortAsk = PortAt & {
  /** The SHA-256, hex, of the state in that browser's cookie. */
  readonly state: string;
  readonly path: string;
};

/** A pass, given once, and where the browser goes with it. */
interface PortPassed {
  readonly pass: string;
  readonly path: string;
  readonly expiresAt: number;
}

/** A grant, signed (lib's port-grant.ts), and until when. */
interface PortGranted {
  readonly grant: string;
  /** The machine's name: its runner's id. */
  readonly runnerId: string;
  readonly exp: number;
}

/** A code's life: one redirect. */
const CODE_MS = 60_000;
/** A pass's: a working day, and never past the session it came from. The next page asks githost again. */
const PASS_MS = 12 * 3600_000;
/** Most passes a person holds: the oldest goes first. A browser holds one for each port it has open. */
const MAX_PASSES = 200;
/** Most codes waiting: each lives a minute. */
const MAX_CODES = 50;

type PortSecret = "code" | "pass";
const PREFIX = { code: "ghac_", pass: "ghap_" } as const;
const SECRET = /^(ghac|ghap)_[A-Za-z0-9_-]{43}\.([1-9]\d{0,15})$/;

/** A new code's or pass's text, naming the account that holds its row. */
function mint(kind: PortSecret, accountId: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return PREFIX[kind] + secret + "." + String(accountId);
}

/** The account a code or pass says holds it; undefined for any other text. */
function holderOf(kind: PortSecret, text: string): number | undefined {
  const match = SECRET.exec(text);
  if (match === null || match[1] + "_" !== PREFIX[kind]) return undefined;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? id : undefined;
}

export type {
  PortAsk as Ask,
  PortAt as At,
  PortGranted as Granted,
  PortPassed as Passed,
  PortSecret as Secret,
};
export { CODE_MS, holderOf, MAX_CODES, MAX_PASSES, mint, PASS_MS };

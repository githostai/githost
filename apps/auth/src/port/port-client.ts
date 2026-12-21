// Typed calls to the port aspect (port.ts): a person's Account for codes and passes, the machine's for grants.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import * as Port from "./port.ts";

/** `POST /ports/code`, at the person: a one-use code. `session` is their browser's own session token. */
async function mintCode(
  access: Client.AccountAccess,
  person: Account.Ref,
  ask: Port.Ask & { readonly session: string },
): Promise<string> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/ports/code",
    { json: ask },
  );
  return (await response.json<{ code: string }>()).code;
}

/** `POST /ports/pass`, at the person: a code used up, for a pass. */
async function takePass(
  access: Client.AccountAccess,
  person: Account.Ref,
  ask: Port.At & { readonly code: string; readonly state: string },
): Promise<Port.Passed> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/ports/pass",
    { json: ask },
  );
  return response.json<Port.Passed>();
}

/** `POST /ports/check`, at the person: throws 404 unless the pass still stands. */
async function check(
  access: Client.AccountAccess,
  person: Account.Ref,
  ask: Port.At & { readonly pass: string },
): Promise<void> {
  await Client.callAccount(access, person, "POST", "/ports/check", {
    json: ask,
  });
}

/**
 * `POST /ports/grant`, at the machine's Account: a minute's grant to one port for the pass's person. An agent's
 * Account for its machine; for a codespace of a person's own, `codespace` its name, at that person's.
 */
async function grant(
  access: Client.AccountAccess,
  machine: Account.Ref,
  ask: {
    readonly pass: string;
    readonly port: number;
    readonly codespace?: string | undefined;
  },
): Promise<Port.Granted> {
  const response = await Client.callAccount(
    access,
    machine,
    "POST",
    "/ports/grant",
    { json: ask },
  );
  return response.json<Port.Granted>();
}

const { holderOf } = Port;

export { check, grant, holderOf, mintCode, takePass };

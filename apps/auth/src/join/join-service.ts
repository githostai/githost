// The join aspect's service scope (backend-service): POST /service/join. A computer knows only its code, so
// this is where a code finds its account: the row that says whose it is goes as it's read, on the primary, so
// of two computers with one code only one gets as far as the account.
import { type Reads, write } from "@githost/directory/d1";
import * as AccountOps from "../account/account-ops.ts";
import type { Env } from "../cloudflare.ts";
import * as Credential from "../credential/credential.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import * as JoinClient from "./join-client.ts";
import * as JoinD1 from "./join-d1.ts";
import * as JoinOps from "./join-ops.ts";

async function postServiceJoin(
  env: Env,
  signin: Reads,
  request: Request,
  rid: string,
): Promise<Response> {
  const body = JoinOps.parseAnswer(await AccountOps.readJson(request));
  const now = Date.now();
  const [taken] = await write(SignInD1.writer(signin), [
    JoinD1.takeQuery(await Credential.hash(body.code), now),
  ]);
  const accountId = taken[0]?.account_id;
  if (accountId === undefined) throw JoinOps.noJoin();
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "join",
    aud: ["auth"],
    acting: { for: accountId },
    rid,
  });
  return AccountOps.json(
    await JoinClient.answer(
      { AccountDomain: env.AccountDomain, token },
      { accountId },
      body,
    ),
  );
}

export { postServiceJoin };

// The goal aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest. The caller passes the credential the route accepts as `access.token`.
import * as Client from "../client.ts";
import { query } from "../client.ts";
import type { Older } from "@githost/lib/older";
import type * as Account from "../account/account.ts";
import type * as Goal from "./goal.ts";

/** A body as its sender had it from a caller: the route checks it (goal-ops.ts's parsers). */
type Unchecked = Readonly<Record<string, unknown>>;

/** `GET /goal`: its goal, the last call on one, and whether the caller may call it. */
async function getGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Goal.Read> {
  const response = await Client.callAccount(access, ref, "GET", "/goal", null);
  return await response.json<Goal.Read>();
}

/** `GET /goal/opens`: whether the agent could be given an issue in `repo` ("owner/name"). */
async function goalOpens(
  access: Client.AccountAccess,
  ref: Account.Ref,
  repo: string,
): Promise<Goal.Opens> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/goal/opens" + query({ repo }),
    null,
  );
  return response.json<Goal.Opens>();
}

/** `PUT /goal`: set it anew, or clear it (null). */
async function setGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.SetBody | { readonly goal: Unchecked | null },
): Promise<Goal.SetView> {
  const response = await Client.callAccount(access, ref, "PUT", "/goal", {
    json: body,
  });
  return await response.json<Goal.SetView>();
}

/** `GET /goal/history`: who set, claimed and called its goals, newest first. */
async function goalHistory(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: {
    readonly before: number | null;
    readonly limit: number | null;
  },
): Promise<Goal.History> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/goal/history" + query(q),
    null,
  );
  return response.json<Goal.History>();
}

/** `POST /goal/claim`: the agent itself says its goal is done. */
async function claimGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.ClaimBody | Unchecked,
): Promise<Goal.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/goal/claim",
    { json: body },
  );
  return await response.json<Goal.View>();
}

/** `POST /goal/calls`: its supervisor calls it done or not yet. */
async function callGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.CallBody | Unchecked,
): Promise<Goal.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/goal/calls",
    { json: body },
  );
  return await response.json<Goal.View>();
}

/** `POST /goal/turn`: the agent's own turn ended; its goal as it stands. */
async function endTurn(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.TurnBody,
): Promise<Goal.Turn> {
  const response = await Client.callAccount(access, ref, "POST", "/goal/turn", {
    json: body,
  });
  // An account still on deploy 61 doesn't say what was just asked: its home's word alone counts, as there.
  const turn = await response.json<Older<Goal.Turn, "asked">>();
  return { ...turn, asked: turn.asked ?? [] };
}

/** `POST /goal/rest`: the agent rests, its goal unmet. */
async function restOnGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.RestBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/goal/rest", { json: body });
}

/** `POST /goal/asked`: the agent asked somebody, and its turn goes on. */
async function askedOnGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.AskedBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/goal/asked", { json: body });
}

/** `POST /goal/answered`: a delivery handed the agent what others wrote. */
async function answeredOnGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.AnsweredBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/goal/answered", {
    json: body,
  });
}

/** `POST /goal/pull`: somebody else merged a pull request the agent opened, or asked for changes there (auth `inbox/wake`). */
async function pullOnGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Goal.OnPull,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/goal/pull", {
    json: body,
  });
}

export {
  pullOnGoal,
  answeredOnGoal,
  askedOnGoal,
  callGoal,
  claimGoal,
  endTurn,
  getGoal,
  goalHistory,
  goalOpens,
  restOnGoal,
  setGoal,
};

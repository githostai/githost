// The push hooks aspect's typed client (backend-client): one function per route in
// pushhooks-routes.ts, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import type {
  Listing,
  ModSecretGrant,
  PastTrial,
  Refusals,
  Trial,
} from "./pushhooks.ts";

/** `GET /push-hooks?per_page=&before=`: the mods, the day's count, a page of runs. */
async function listPushHooks(
  access: CollabAccess,
  repoId: number,
  page: {
    readonly perPage?: number;
    readonly before?: number;
    /** Each mod's code too, its lines and comments as the file has them. */
    readonly code?: true;
  },
): Promise<Listing> {
  const q = new URLSearchParams();
  if (page.perPage !== undefined) q.set("per_page", String(page.perPage));
  if (page.before !== undefined) q.set("before", String(page.before));
  if (page.code === true) q.set("code", "1");
  const s = q.toString();
  const res = await callRepo(
    access,
    repoId,
    "GET",
    "/push-hooks" + (s === "" ? "" : "?" + s),
  );
  return res.json<Listing>();
}

/** `GET /push-hooks/mods/:file/refused`: what one mod has refused, and how often. */
async function getRefusals(
  access: CollabAccess,
  repoId: number,
  file: string,
): Promise<Refusals> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      `/push-hooks/mods/${encodeURIComponent(file)}/refused`,
    )
  ).json<Refusals>();
}

/** `POST /push-hooks/start-answer`: auth's answer to a hook's `$.start`, recorded on its run (auth `pushhooks/start`). */
async function startAnswer(
  access: CollabAccess,
  repoId: number,
  answer: {
    readonly key: string;
    readonly session: string | null;
    readonly why: string | null;
  },
): Promise<void> {
  await callRepo(access, repoId, "POST", "/push-hooks/start-answer", answer);
}

/**
 * `POST /push-hooks/calls/rate`: count one API request of the mod's run whose seal `access` carries. 401
 * once the run has ended. `late`: a conditional read's cost, known only once it answered.
 */
async function chargeMod(
  access: CollabAccess,
  repoId: number,
  meter: Meter,
  late = false,
): Promise<RateState> {
  return (
    await callRepo(access, repoId, "POST", "/push-hooks/calls/rate", {
      meter,
      late,
    })
  ).json<RateState>();
}

/** `POST /push-hooks/try`: what a mod would do about one event, or on its schedule, with nothing done. */
async function tryMod(
  access: CollabAccess,
  repoId: number,
  body: unknown,
): Promise<Trial | PastTrial> {
  return (await callRepo(access, repoId, "POST", "/push-hooks/try", body)).json<
    Trial | PastTrial
  >();
}

/** `GET /push-hooks/secrets`: what the mods may send, and where; never a value. */
async function listModSecrets(
  access: CollabAccess,
  repoId: number,
): Promise<{ readonly secrets: readonly ModSecretGrant[] }> {
  return (await callRepo(access, repoId, "GET", "/push-hooks/secrets")).json<{
    readonly secrets: readonly ModSecretGrant[];
  }>();
}

/** `PUT /push-hooks/secrets/:name`: true when it's new. */
async function grantModSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
  body: unknown,
): Promise<boolean> {
  const res = await callRepo(
    access,
    repoId,
    "PUT",
    "/push-hooks/secrets/" + encodeURIComponent(name),
    body,
  );
  return res.status === 201;
}

/** `DELETE /push-hooks/secrets/:name`. */
async function revokeModSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    "/push-hooks/secrets/" + encodeURIComponent(name),
  );
}

export {
  chargeMod,
  getRefusals,
  grantModSecret,
  listModSecrets,
  listPushHooks,
  revokeModSecret,
  startAnswer,
  tryMod,
};

// The push hooks aspect's typed client (backend-client): one function per route in
// pushhooks-routes.ts, each one call to `r<repoId>`, on issues-client.ts's callRepo.
import { HttpError } from "@githost/lib/http-error";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import type { Older } from "@githost/lib/older";
import type { RegisteredHook, ModsPermissions } from "@githost/hooks/types";
import type {
  Landed,
  Listing,
  ModSecretGrant,
  PastTrial,
  Trial,
} from "./pushhooks.ts";

// ---- a repository's object still on deploy 59, for the few minutes a deploy takes: out after 60 (githost#931) ----

/** Its one file, and what its secrets and trials don't name. */
const OLDER_FILE = "register.ts";

interface OlderListing extends Older<Omit<Listing, "mods">, "refused"> {
  readonly registration: {
    readonly bundle: string | null;
    readonly hooks: readonly RegisteredHook[];
  } | null;
  readonly permissions: ModsPermissions | null;
  readonly landed: Landed | null;
}

/** `got` as this version answers it: the one file is one mod. */
function listingOf(got: Older<Listing, "refused"> | OlderListing): Listing {
  // One on deploy 61 doesn't keep them (githost#931).
  const refused = got.refused ?? [];
  if ("mods" in got) return { ...got, refused };
  const { registration, permissions, landed, ...rest } = got;
  return {
    ...rest,
    refused,
    mods:
      registration === null || registration.bundle === null
        ? []
        : [
            {
              file: OLDER_FILE,
              path: `.githost/${OLDER_FILE}`,
              bundle: registration.bundle,
              hooks: registration.hooks,
              permissions: permissions ?? {},
              landed,
            },
          ],
  };
}

type OlderGrant = Omit<ModSecretGrant, "mods"> &
  Partial<Pick<ModSecretGrant, "mods">>;

type OlderTrial<T extends Trial | PastTrial> = Omit<T, "file"> & {
  readonly file: Omit<Trial["file"], "name"> &
    Partial<Pick<Trial["file"], "name">>;
};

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
  return listingOf(await res.json<Older<Listing, "refused"> | OlderListing>());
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
  const got = await (
    await callRepo(access, repoId, "POST", "/push-hooks/try", body)
  ).json<OlderTrial<Trial> | OlderTrial<PastTrial>>();
  return { ...got, file: { name: OLDER_FILE, ...got.file } };
}

/** `GET /push-hooks/secrets`: what the mods may send, and where; never a value. */
async function listModSecrets(
  access: CollabAccess,
  repoId: number,
): Promise<{ readonly secrets: readonly ModSecretGrant[] }> {
  const { secrets } = await (
    await callRepo(access, repoId, "GET", "/push-hooks/secrets")
  ).json<{ readonly secrets: readonly OlderGrant[] }>();
  return {
    secrets: secrets.map((g) => ({ ...g, mods: g.mods ?? [OLDER_FILE] })),
  };
}

/**
 * Refuses to give a secret while the repository's object is on deploy 59, which doesn't read `mods`: it would give
 * the secret to its one file, whichever mod was named. An object only moves on to newer code, so one that reads
 * `mods` when it's asked still does when the secret comes.
 */
async function requireEachMod(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  const res = await callRepo(access, repoId, "GET", "/push-hooks/secrets");
  const { eachMod } = await res.json<{ readonly eachMod?: true }>();
  if (eachMod === undefined)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "githost is being updated and can't give a secret to one mod yet. Nothing was changed: try again in a few minutes",
    });
}

/** `PUT /push-hooks/secrets/:name`: true when it's new. First requireEachMod: 2 calls. */
async function grantModSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
  body: unknown,
): Promise<boolean> {
  await requireEachMod(access, repoId);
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
  grantModSecret,
  listModSecrets,
  listPushHooks,
  revokeModSecret,
  startAnswer,
  tryMod,
};
